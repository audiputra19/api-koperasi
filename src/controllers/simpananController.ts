import { Request, Response } from "express";
import connKopsas from "../config/db/kopsas";
import { RowDataPacket } from "mysql2";
import { PoolConnection } from "mysql2/promise";
import moment from "moment-timezone";
import { generateNomorDokumen } from "./kasirController";
import { cekIzin } from "./pengaturanController";

// Simpanan anggota dicatat sebagai riwayat transaksi: tiap baris = setor / tarik untuk 1 anggota & 1 jenis
// (pokok, wajib, sukarela). Saldo = jumlah setor - jumlah tarik. Saldo awal dari Excel (per 20/11/2026) masuk
// sebagai baris setor biasa dengan keterangan "Saldo awal". Satu kali input (bisa banyak anggota sekaligus,
// mis. potongan wajib bulanan) memakai 1 nomor 0001/SMP/KOPSA/MM/YY.
// Input/ubah/hapus = izin "simpanan.kelola" (bawaan hanya Admin).

export const JENIS_SIMPANAN = ["pokok", "wajib", "sukarela"];
const TIPE_SIMPANAN = ["setor", "tarik"];
const NAMA_JENIS: Record<string, string> = { pokok: "Simpanan Pokok", wajib: "Simpanan Wajib", sukarela: "Simpanan Sukarela" };
const MAKS_JUMLAH = 1_000_000_000;
const MAKS_ANGGOTA_SEKALI = 1000;

// tabel simpanan dibuat otomatis kalau belum ada (definisi sama dengan file SQL saldo awal)
let tabelSimpananSiap: Promise<void> | null = null;
export const siapkanTabelSimpanan = () => {
    tabelSimpananSiap ??= (async () => {
        await connKopsas.query(
            `CREATE TABLE IF NOT EXISTS simpanan (
                id_simpanan INT NOT NULL AUTO_INCREMENT PRIMARY KEY,
                no_simpanan VARCHAR(30) NOT NULL,
                tanggal DATETIME NOT NULL,
                kd_pelanggan VARCHAR(50) NOT NULL,
                nama VARCHAR(255) NULL,
                jenis VARCHAR(20) NOT NULL,
                tipe VARCHAR(10) NOT NULL DEFAULT 'setor',
                jumlah DOUBLE NOT NULL DEFAULT 0,
                keterangan VARCHAR(255) NULL,
                user_buat VARCHAR(255) NULL,
                tanggal_buat DATETIME NULL,
                user_ubah VARCHAR(255) NULL,
                tanggal_ubah DATETIME NULL,
                INDEX idx_simpanan_pelanggan (kd_pelanggan, jenis),
                INDEX idx_simpanan_tanggal (tanggal),
                INDEX idx_simpanan_nomor (no_simpanan)
            ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4`
        );
    })().catch((error) => {
        tabelSimpananSiap = null;
        throw error;
    });
    return tabelSimpananSiap;
}

const sekarangJakarta = () => moment().tz("Asia/Jakarta").format("YYYY-MM-DD HH:mm:ss");
const teks = (v: unknown, maks = 255) => String(v ?? "").trim().slice(0, maks);
const formatRupiah = (n: number) => `Rp ${Math.round(n).toLocaleString("id-ID")}`;

// tanggal dari form ("YYYY-MM-DD", kosong = hari ini) → DATETIME dengan jam sekarang
const tanggalDari = (v: unknown): string | null => {
    if (v === undefined || v === null || v === "") return sekarangJakarta();
    const t = moment.tz(String(v), "YYYY-MM-DD", true, "Asia/Jakarta");
    if (!t.isValid()) return null;
    return `${t.format("YYYY-MM-DD")} ${moment().tz("Asia/Jakarta").format("HH:mm:ss")}`;
}

const jumlahValid = (v: unknown) => {
    const n = Math.round(Number(v));
    return Number.isFinite(n) && n > 0 && n <= MAKS_JUMLAH ? n : null;
}

const ambilLock = async (connection: PoolConnection) => {
    const [rowLock] = await connection.query<RowDataPacket[]>(`SELECT GET_LOCK('kopsa_simpanan', 10) AS dapat`);
    return Number(rowLock[0]?.dapat) === 1;
}

// saldo per anggota untuk 1 jenis (semua tanggal), kecualiId = baris yang sedang diubah/dihapus
const saldoJenis = async (connection: PoolConnection, kodeList: string[], jenis: string, kecualiId?: number) => {
    const [rows] = await connection.query<RowDataPacket[]>(
        `SELECT kd_pelanggan, SUM(CASE WHEN tipe = 'tarik' THEN -jumlah ELSE jumlah END) AS saldo
        FROM simpanan
        WHERE kd_pelanggan IN (?) AND jenis = ? ${kecualiId ? "AND id_simpanan <> ?" : ""}
        GROUP BY kd_pelanggan`,
        kecualiId ? [kodeList, jenis, kecualiId] : [kodeList, jenis]
    );
    return new Map(rows.map((r) => [String(r.kd_pelanggan), Number(r.saldo ?? 0)]));
}

const ubahKeKlien = (row: RowDataPacket) => ({
    idSimpanan: row.id_simpanan,
    noSimpanan: row.no_simpanan,
    tanggal: row.tanggal,
    kdPelanggan: String(row.kd_pelanggan),
    nama: row.nama ?? "",
    jenis: row.jenis,
    tipe: row.tipe,
    jumlah: Number(row.jumlah),
    keterangan: row.keterangan ?? "",
    userBuat: row.user_buat ?? null,
    tanggalBuat: row.tanggal_buat ?? null,
    userUbah: row.user_ubah ?? null,
    tanggalUbah: row.tanggal_ubah ?? null,
});

// body { kdPelanggan?, tglDari?, tglSampai? } — riwayat transaksi, terbaru di atas (maks 5000)
export const getSimpananController = async (req: Request, res: Response) => {
    const { kdPelanggan, tglDari, tglSampai } = req.body ?? {};
    const formatTanggal = /^\d{4}-\d{2}-\d{2}$/;

    try {
        await siapkanTabelSimpanan();
        const kondisi: string[] = [];
        const params: unknown[] = [];
        if (kdPelanggan) {
            kondisi.push(`kd_pelanggan = ?`);
            params.push(String(kdPelanggan));
        }
        if (formatTanggal.test(String(tglDari ?? ""))) {
            kondisi.push(`tanggal >= ?`);
            params.push(tglDari);
        }
        if (formatTanggal.test(String(tglSampai ?? ""))) {
            kondisi.push(`tanggal < DATE_ADD(?, INTERVAL 1 DAY)`);
            params.push(tglSampai);
        }
        const [rows] = await connKopsas.query<RowDataPacket[]>(
            `SELECT * FROM simpanan ${kondisi.length ? `WHERE ${kondisi.join(" AND ")}` : ""}
            ORDER BY tanggal DESC, id_simpanan DESC LIMIT 5000`,
            params
        );
        res.status(200).json(rows.map(ubahKeKlien));
    } catch (error) {
        console.error("Get Simpanan Error:", error);
        res.status(400).json({ message: "Terjadi kesalahan pada server" });
    }
}

// body { kdPelanggan? } — saldo per anggota (pokok, wajib, sukarela), urut nama
export const getSaldoSimpananController = async (req: Request, res: Response) => {
    const { kdPelanggan } = req.body ?? {};

    try {
        await siapkanTabelSimpanan();
        const [rows] = await connKopsas.query<RowDataPacket[]>(
            `SELECT kd_pelanggan,
                SUBSTRING_INDEX(GROUP_CONCAT(nama ORDER BY id_simpanan DESC SEPARATOR '\\n'), '\\n', 1) AS nama,
                SUM(CASE WHEN jenis = 'pokok' THEN (CASE WHEN tipe = 'tarik' THEN -jumlah ELSE jumlah END) ELSE 0 END) AS pokok,
                SUM(CASE WHEN jenis = 'wajib' THEN (CASE WHEN tipe = 'tarik' THEN -jumlah ELSE jumlah END) ELSE 0 END) AS wajib,
                SUM(CASE WHEN jenis = 'sukarela' THEN (CASE WHEN tipe = 'tarik' THEN -jumlah ELSE jumlah END) ELSE 0 END) AS sukarela,
                MAX(tanggal) AS terakhir
            FROM simpanan
            ${kdPelanggan ? "WHERE kd_pelanggan = ?" : ""}
            GROUP BY kd_pelanggan
            ORDER BY nama`,
            kdPelanggan ? [String(kdPelanggan)] : []
        );
        res.status(200).json(rows.map((r) => {
            const pokok = Number(r.pokok ?? 0);
            const wajib = Number(r.wajib ?? 0);
            const sukarela = Number(r.sukarela ?? 0);
            return {
                kdPelanggan: String(r.kd_pelanggan),
                nama: r.nama ?? "",
                pokok, wajib, sukarela,
                total: pokok + wajib + sukarela,
                terakhir: r.terakhir ?? null,
            };
        }));
    } catch (error) {
        console.error("Get Saldo Simpanan Error:", error);
        res.status(400).json({ message: "Terjadi kesalahan pada server" });
    }
}

// body { tanggal, jenis, tipe, keterangan, items: [{ kdPelanggan, nama, jumlah }], userBuat, role }
export const inputSimpananController = async (req: Request, res: Response) => {
    const { tanggal, jenis, tipe, keterangan, items, userBuat, role } = req.body ?? {};

    if (!JENIS_SIMPANAN.includes(jenis)) return res.status(400).json({ message: "Jenis simpanan tidak valid." });
    if (!TIPE_SIMPANAN.includes(tipe)) return res.status(400).json({ message: "Pilih setor atau tarik." });
    const waktu = tanggalDari(tanggal);
    if (!waktu) return res.status(400).json({ message: "Tanggal tidak valid." });
    if (!Array.isArray(items) || items.length === 0) return res.status(400).json({ message: "Pilih minimal 1 anggota." });
    if (items.length > MAKS_ANGGOTA_SEKALI) return res.status(400).json({ message: `Maksimal ${MAKS_ANGGOTA_SEKALI} anggota sekali simpan.` });

    // satu anggota hanya sekali per input
    const daftar = new Map<string, { kode: string; nama: string; jumlah: number }>();
    for (const item of items) {
        const kode = teks(item?.kdPelanggan, 50);
        const jumlah = jumlahValid(item?.jumlah);
        if (!kode) return res.status(400).json({ message: "Kode anggota wajib diisi." });
        if (!jumlah) return res.status(400).json({ message: `Jumlah untuk ${teks(item?.nama) || kode} harus lebih dari 0.` });
        if (daftar.has(kode)) return res.status(400).json({ message: `${teks(item?.nama) || kode} tercantum lebih dari sekali.` });
        daftar.set(kode, { kode, nama: teks(item?.nama), jumlah });
    }

    let connection: PoolConnection | null = null;
    let dapatLock = false;
    try {
        await siapkanTabelSimpanan();
        const ditolak = await cekIzin(role, "simpanan.kelola");
        if (ditolak) return res.status(403).json({ message: ditolak });

        connection = await connKopsas.getConnection();
        dapatLock = await ambilLock(connection);
        if (!dapatLock) return res.status(503).json({ message: "Server sedang sibuk, silakan coba lagi." });

        const total = [...daftar.values()].reduce((s, d) => s + d.jumlah, 0);
        // anti dobel: input yang sama (jenis, tipe, tanggal, jumlah anggota, total) dalam 1 menit terakhir
        const [rowsSama] = await connection.query<RowDataPacket[]>(
            `SELECT no_simpanan FROM simpanan
            WHERE jenis = ? AND tipe = ? AND DATE(tanggal) = DATE(?) AND tanggal_buat >= ?
            GROUP BY no_simpanan
            HAVING COUNT(*) = ? AND SUM(jumlah) = ?
            ORDER BY MAX(id_simpanan) DESC LIMIT 1`,
            [jenis, tipe, waktu, moment().tz("Asia/Jakarta").subtract(1, "minute").format("YYYY-MM-DD HH:mm:ss"), daftar.size, total]
        );
        if (rowsSama[0]) {
            return res.status(200).json({ message: `Simpanan sudah tersimpan (No. ${rowsSama[0].no_simpanan}).`, noSimpanan: rowsSama[0].no_simpanan });
        }

        // penarikan tidak boleh melebihi saldo jenis itu
        if (tipe === "tarik") {
            const saldo = await saldoJenis(connection, [...daftar.keys()], jenis);
            for (const d of daftar.values()) {
                const ada = saldo.get(d.kode) ?? 0;
                if (d.jumlah > ada) {
                    return res.status(400).json({ message: `Saldo ${NAMA_JENIS[jenis]} ${d.nama || d.kode} hanya ${formatRupiah(ada)}.` });
                }
            }
        }

        await connection.beginTransaction();
        const noSimpanan = await generateNomorDokumen(connection, "simpanan", "no_simpanan", "SMP", waktu);
        const sekarang = sekarangJakarta();
        await connection.query(
            `INSERT INTO simpanan (no_simpanan, tanggal, kd_pelanggan, nama, jenis, tipe, jumlah, keterangan, user_buat, tanggal_buat) VALUES ?`,
            [[...daftar.values()].map((d) => [
                noSimpanan, waktu, d.kode, d.nama || null, jenis, tipe, d.jumlah, teks(keterangan) || null, teks(userBuat) || null, sekarang,
            ])]
        );
        await connection.commit();

        const pesanAnggota = daftar.size === 1 ? ([...daftar.values()][0].nama || [...daftar.values()][0].kode) : `${daftar.size} anggota`;
        res.status(200).json({
            message: `${tipe === "tarik" ? "Penarikan" : "Setoran"} ${NAMA_JENIS[jenis]} ${pesanAnggota} tersimpan (No. ${noSimpanan}).`,
            noSimpanan,
        });
    } catch (error) {
        await connection?.rollback().catch(() => {});
        console.error("Input Simpanan Error:", error);
        res.status(400).json({ message: "Terjadi kesalahan pada server" });
    } finally {
        if (connection) {
            if (dapatLock) await connection.query(`SELECT RELEASE_LOCK('kopsa_simpanan')`).catch(() => {});
            connection.release();
        }
    }
}

// body { idSimpanan, tanggal, jumlah, keterangan, userUbah, role } — ubah 1 baris (anggota, jenis & tipe tetap)
export const updateSimpananController = async (req: Request, res: Response) => {
    const { idSimpanan, tanggal, jumlah, keterangan, userUbah, role } = req.body ?? {};
    if (!idSimpanan) return res.status(400).json({ message: "Data simpanan tidak valid." });
    const nilai = jumlahValid(jumlah);
    if (!nilai) return res.status(400).json({ message: "Jumlah harus lebih dari 0." });
    if (!tanggal || !moment.tz(String(tanggal), "YYYY-MM-DD", true, "Asia/Jakarta").isValid()) {
        return res.status(400).json({ message: "Tanggal tidak valid." });
    }

    let connection: PoolConnection | null = null;
    let dapatLock = false;
    try {
        await siapkanTabelSimpanan();
        const ditolak = await cekIzin(role, "simpanan.kelola");
        if (ditolak) return res.status(403).json({ message: ditolak });

        connection = await connKopsas.getConnection();
        dapatLock = await ambilLock(connection);
        if (!dapatLock) return res.status(503).json({ message: "Server sedang sibuk, silakan coba lagi." });

        const [rows] = await connection.query<RowDataPacket[]>(`SELECT * FROM simpanan WHERE id_simpanan = ?`, [idSimpanan]);
        const lama = rows[0];
        if (!lama) return res.status(404).json({ message: "Data simpanan tidak ditemukan." });

        // saldo setelah diubah tidak boleh minus
        const saldo = (await saldoJenis(connection, [String(lama.kd_pelanggan)], lama.jenis, Number(idSimpanan))).get(String(lama.kd_pelanggan)) ?? 0;
        const saldoBaru = saldo + (lama.tipe === "tarik" ? -nilai : nilai);
        if (saldoBaru < 0) {
            return res.status(400).json({ message: `Saldo ${NAMA_JENIS[lama.jenis]} ${lama.nama || lama.kd_pelanggan} akan minus (${formatRupiah(saldoBaru)}).` });
        }

        // jam lama dipertahankan, hanya tanggal yang diganti
        const jamLama = moment(lama.tanggal).tz("Asia/Jakarta").format("HH:mm:ss");
        await connection.query(
            `UPDATE simpanan SET tanggal = ?, jumlah = ?, keterangan = ?, user_ubah = ?, tanggal_ubah = ? WHERE id_simpanan = ?`,
            [`${tanggal} ${jamLama}`, nilai, teks(keterangan) || null, teks(userUbah) || null, sekarangJakarta(), idSimpanan]
        );
        res.status(200).json({ message: `Simpanan ${lama.no_simpanan} (${lama.nama || lama.kd_pelanggan}) berhasil diubah.` });
    } catch (error) {
        console.error("Update Simpanan Error:", error);
        res.status(400).json({ message: "Terjadi kesalahan pada server" });
    } finally {
        if (connection) {
            if (dapatLock) await connection.query(`SELECT RELEASE_LOCK('kopsa_simpanan')`).catch(() => {});
            connection.release();
        }
    }
}

// body { idSimpanan, role }
export const deleteSimpananController = async (req: Request, res: Response) => {
    const { idSimpanan, role } = req.body ?? {};
    if (!idSimpanan) return res.status(400).json({ message: "Data simpanan tidak valid." });

    let connection: PoolConnection | null = null;
    let dapatLock = false;
    try {
        await siapkanTabelSimpanan();
        const ditolak = await cekIzin(role, "simpanan.kelola");
        if (ditolak) return res.status(403).json({ message: ditolak });

        connection = await connKopsas.getConnection();
        dapatLock = await ambilLock(connection);
        if (!dapatLock) return res.status(503).json({ message: "Server sedang sibuk, silakan coba lagi." });

        const [rows] = await connection.query<RowDataPacket[]>(`SELECT * FROM simpanan WHERE id_simpanan = ?`, [idSimpanan]);
        const lama = rows[0];
        if (!lama) return res.status(404).json({ message: "Data simpanan tidak ditemukan." });

        // menghapus setoran tidak boleh membuat saldo minus (sudah ada penarikan sesudahnya)
        if (lama.tipe === "setor") {
            const saldo = (await saldoJenis(connection, [String(lama.kd_pelanggan)], lama.jenis, Number(idSimpanan))).get(String(lama.kd_pelanggan)) ?? 0;
            if (saldo < 0) {
                return res.status(400).json({ message: `Setoran tidak bisa dihapus: saldo ${NAMA_JENIS[lama.jenis]} ${lama.nama || lama.kd_pelanggan} akan minus. Hapus penarikannya dulu.` });
            }
        }

        await connection.query(`DELETE FROM simpanan WHERE id_simpanan = ?`, [idSimpanan]);
        res.status(200).json({ message: `Simpanan ${lama.no_simpanan} (${lama.nama || lama.kd_pelanggan}) berhasil dihapus.` });
    } catch (error) {
        console.error("Delete Simpanan Error:", error);
        res.status(400).json({ message: "Terjadi kesalahan pada server" });
    } finally {
        if (connection) {
            if (dapatLock) await connection.query(`SELECT RELEASE_LOCK('kopsa_simpanan')`).catch(() => {});
            connection.release();
        }
    }
}
