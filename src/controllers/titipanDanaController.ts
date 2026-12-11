import { Request, Response } from "express";
import connKopsas from "../config/db/kopsas";
import { ResultSetHeader, RowDataPacket } from "mysql2";
import { PoolConnection } from "mysql2/promise";
import moment from "moment-timezone";
import { cekIzin } from "./pengaturanController";

// Titipan dana: potongan gaji titipan pihak lain (mis. iuran SPSI) per anggota per bulan.
// Satu bulan disimpan utuh sekaligus (isi lama bulan itu diganti). Bulan yang belum disimpan memakai isi bulan
// tersimpan terakhir sebelumnya sebagai isian awal (nilainya biasanya sama tiap bulan), tetap bisa diubah dulu.
// Simpan/hapus = izin "titipan.kelola" (bawaan hanya Admin).

const MAKS_JUMLAH = 1_000_000_000;
const MAKS_BARIS = 3000;
const FORMAT_BULAN = /^\d{4}-(0[1-9]|1[0-2])$/;

let tabelTitipanSiap: Promise<void> | null = null;
export const siapkanTabelTitipan = () => {
    tabelTitipanSiap ??= (async () => {
        await connKopsas.query(
            `CREATE TABLE IF NOT EXISTS titipan_dana_bulan (
                bulan CHAR(7) NOT NULL PRIMARY KEY,
                user_ubah VARCHAR(255) NULL,
                tanggal_ubah DATETIME NULL
            ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4`
        );
        await connKopsas.query(
            `CREATE TABLE IF NOT EXISTS titipan_dana (
                id_titipan INT NOT NULL AUTO_INCREMENT PRIMARY KEY,
                bulan CHAR(7) NOT NULL,
                kd_pelanggan VARCHAR(50) NOT NULL,
                nama VARCHAR(255) NULL,
                keterangan VARCHAR(100) NOT NULL,
                jumlah DOUBLE NOT NULL DEFAULT 0,
                urutan INT NOT NULL DEFAULT 0,
                INDEX idx_titipan_bulan (bulan, urutan),
                INDEX idx_titipan_pelanggan (kd_pelanggan, bulan)
            ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4`
        );
    })().catch((error) => {
        tabelTitipanSiap = null;
        throw error;
    });
    return tabelTitipanSiap;
}

const sekarangJakarta = () => moment().tz("Asia/Jakarta").format("YYYY-MM-DD HH:mm:ss");
const teks = (v: unknown, maks = 255) => String(v ?? "").trim().replace(/\s+/g, " ").slice(0, maks);
const NAMA_BULAN = ["Januari", "Februari", "Maret", "April", "Mei", "Juni", "Juli", "Agustus", "September", "Oktober", "November", "Desember"];
const namaBulan = (bulan: string) => `${NAMA_BULAN[Number(bulan.slice(5, 7)) - 1]} ${bulan.slice(0, 4)}`;

const ambilLock = async (connection: PoolConnection) => {
    const [rowLock] = await connection.query<RowDataPacket[]>(`SELECT GET_LOCK('kopsa_titipan_dana', 10) AS dapat`);
    return Number(rowLock[0]?.dapat) === 1;
}

// body { bulan: "YYYY-MM", kdPelanggan? } → isi bulan itu; kalau belum disimpan, isi bulan tersimpan terakhir sebelumnya
// { bulan, tersimpan, bulanSumber (null = belum ada data sama sekali), userUbah, tanggalUbah, data: [...] }
export const getTitipanDanaController = async (req: Request, res: Response) => {
    const { bulan, kdPelanggan } = req.body ?? {};
    if (!FORMAT_BULAN.test(String(bulan ?? ""))) return res.status(400).json({ message: "Bulan tidak valid." });

    try {
        await siapkanTabelTitipan();
        const [rowsBulan] = await connKopsas.query<RowDataPacket[]>(
            `SELECT bulan, user_ubah, tanggal_ubah FROM titipan_dana_bulan WHERE bulan <= ? ORDER BY bulan DESC LIMIT 1`,
            [bulan]
        );
        const sumber = rowsBulan[0];
        const data = sumber
            ? (await connKopsas.query<RowDataPacket[]>(
                `SELECT kd_pelanggan, nama, keterangan, jumlah FROM titipan_dana
                WHERE bulan = ? ${kdPelanggan ? "AND kd_pelanggan = ?" : ""}
                ORDER BY urutan, id_titipan`,
                kdPelanggan ? [sumber.bulan, String(kdPelanggan)] : [sumber.bulan]
            ))[0]
            : [];

        res.status(200).json({
            bulan,
            tersimpan: sumber?.bulan === bulan,
            bulanSumber: sumber?.bulan ?? null,
            userUbah: sumber?.user_ubah ?? null,
            tanggalUbah: sumber?.tanggal_ubah ?? null,
            data: data.map((r) => ({
                kdPelanggan: String(r.kd_pelanggan),
                nama: r.nama ?? "",
                keterangan: r.keterangan ?? "",
                jumlah: Number(r.jumlah),
            })),
        });
    } catch (error) {
        console.error("Get Titipan Dana Error:", error);
        res.status(400).json({ message: "Terjadi kesalahan pada server" });
    }
}

// body { bulan, items: [{ kdPelanggan, nama, keterangan, jumlah }], userUbah, role } — isi bulan itu diganti semua
export const simpanTitipanDanaController = async (req: Request, res: Response) => {
    const { bulan, items, userUbah, role } = req.body ?? {};
    if (!FORMAT_BULAN.test(String(bulan ?? ""))) return res.status(400).json({ message: "Bulan tidak valid." });
    if (!Array.isArray(items)) return res.status(400).json({ message: "Data titipan tidak valid." });
    if (items.length > MAKS_BARIS) return res.status(400).json({ message: `Maksimal ${MAKS_BARIS} baris per bulan.` });

    // anggota + keterangan yang sama hanya sekali dalam 1 bulan
    const daftar: { kode: string; nama: string; keterangan: string; jumlah: number }[] = [];
    const sudah = new Set<string>();
    for (const item of items) {
        const kode = teks(item?.kdPelanggan, 50);
        const nama = teks(item?.nama);
        const keterangan = teks(item?.keterangan, 100);
        const jumlah = Math.round(Number(item?.jumlah));
        const siapa = nama || kode;
        if (!kode) return res.status(400).json({ message: "Kode anggota wajib diisi." });
        if (!keterangan) return res.status(400).json({ message: `Titipan untuk ${siapa} belum diisi (mis. SPSI).` });
        if (!Number.isFinite(jumlah) || jumlah <= 0 || jumlah > MAKS_JUMLAH) {
            return res.status(400).json({ message: `Jumlah titipan ${keterangan} ${siapa} harus lebih dari 0.` });
        }
        const kunci = `${kode}\n${keterangan.toLowerCase()}`;
        if (sudah.has(kunci)) return res.status(400).json({ message: `Titipan ${keterangan} ${siapa} tercantum lebih dari sekali.` });
        sudah.add(kunci);
        daftar.push({ kode, nama, keterangan, jumlah });
    }

    let connection: PoolConnection | null = null;
    let dapatLock = false;
    try {
        await siapkanTabelTitipan();
        const ditolak = await cekIzin(role, "titipan.kelola");
        if (ditolak) return res.status(403).json({ message: ditolak });

        connection = await connKopsas.getConnection();
        dapatLock = await ambilLock(connection);
        if (!dapatLock) return res.status(503).json({ message: "Server sedang sibuk, silakan coba lagi." });

        await connection.beginTransaction();
        await connection.query(`DELETE FROM titipan_dana WHERE bulan = ?`, [bulan]);
        if (daftar.length > 0) {
            await connection.query(
                `INSERT INTO titipan_dana (bulan, kd_pelanggan, nama, keterangan, jumlah, urutan) VALUES ?`,
                [daftar.map((d, i) => [bulan, d.kode, d.nama || null, d.keterangan, d.jumlah, i + 1])]
            );
        }
        await connection.query(
            `INSERT INTO titipan_dana_bulan (bulan, user_ubah, tanggal_ubah) VALUES (?, ?, ?)
            ON DUPLICATE KEY UPDATE user_ubah = VALUES(user_ubah), tanggal_ubah = VALUES(tanggal_ubah)`,
            [bulan, teks(userUbah) || null, sekarangJakarta()]
        );
        await connection.commit();

        const total = daftar.reduce((s, d) => s + d.jumlah, 0);
        res.status(200).json({
            message: `Titipan dana ${namaBulan(bulan)} tersimpan (${daftar.length} baris, Rp ${total.toLocaleString("id-ID")}).`,
        });
    } catch (error) {
        await connection?.rollback().catch(() => {});
        console.error("Simpan Titipan Dana Error:", error);
        res.status(400).json({ message: "Terjadi kesalahan pada server" });
    } finally {
        if (connection) {
            if (dapatLock) await connection.query(`SELECT RELEASE_LOCK('kopsa_titipan_dana')`).catch(() => {});
            connection.release();
        }
    }
}

// body { bulan, role } — hapus isi bulan itu (kembali "belum disimpan", isian awal ikut bulan sebelumnya lagi)
export const hapusTitipanDanaController = async (req: Request, res: Response) => {
    const { bulan, role } = req.body ?? {};
    if (!FORMAT_BULAN.test(String(bulan ?? ""))) return res.status(400).json({ message: "Bulan tidak valid." });

    let connection: PoolConnection | null = null;
    let dapatLock = false;
    try {
        await siapkanTabelTitipan();
        const ditolak = await cekIzin(role, "titipan.kelola");
        if (ditolak) return res.status(403).json({ message: ditolak });

        connection = await connKopsas.getConnection();
        dapatLock = await ambilLock(connection);
        if (!dapatLock) return res.status(503).json({ message: "Server sedang sibuk, silakan coba lagi." });

        await connection.beginTransaction();
        await connection.query(`DELETE FROM titipan_dana WHERE bulan = ?`, [bulan]);
        const [hasil] = await connection.query<ResultSetHeader>(`DELETE FROM titipan_dana_bulan WHERE bulan = ?`, [bulan]);
        await connection.commit();

        if (!hasil.affectedRows) {
            return res.status(404).json({ message: `Titipan dana ${namaBulan(bulan)} belum pernah disimpan.` });
        }
        res.status(200).json({ message: `Titipan dana ${namaBulan(bulan)} berhasil dihapus.` });
    } catch (error) {
        await connection?.rollback().catch(() => {});
        console.error("Hapus Titipan Dana Error:", error);
        res.status(400).json({ message: "Terjadi kesalahan pada server" });
    } finally {
        if (connection) {
            if (dapatLock) await connection.query(`SELECT RELEASE_LOCK('kopsa_titipan_dana')`).catch(() => {});
            connection.release();
        }
    }
}
