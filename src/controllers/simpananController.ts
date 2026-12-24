import { Request, Response } from "express";
import connKopsas from "../config/db/kopsas";
import { RowDataPacket } from "mysql2";
import { PoolConnection } from "mysql2/promise";
import moment from "moment-timezone";
import { generateNomorDokumen, tambahKolomJikaBelumAda } from "./kasirController";
import { cekIzin } from "./pengaturanController";

// Simpanan anggota dicatat sebagai riwayat transaksi: tiap baris = setor / tarik untuk 1 anggota & 1 jenis
// (pokok, wajib, sukarela). Saldo = jumlah setor - jumlah tarik. Saldo awal dari Excel (per 20/11/2026) masuk
// sebagai baris setor biasa dengan keterangan "Saldo awal". Satu kali input (bisa banyak anggota sekaligus,
// mis. potongan wajib bulanan) memakai 1 nomor 0001/SMP/KOPSA/MM/YY.
// Input/ubah/hapus = izin "simpanan.kelola" (bawaan hanya Admin).
// Setoran rutin (wajib & sukarela): 1 baris simpanan_rutin = 1 anggota yang setor tiap bulan tanpa batas waktu. Baris
// bulanannya (tanggal 21) dibuat otomatis di tabel simpanan sampai bulan depan. Mengubah / menghapus satu bulan berlaku
// untuk bulan itu dan seterusnya. Setoran yang tanggalnya belum tiba tidak dihitung ke saldo.

export const JENIS_SIMPANAN = ["pokok", "wajib", "sukarela"];
const TIPE_SIMPANAN = ["setor", "tarik"];
const NAMA_JENIS: Record<string, string> = { pokok: "Simpanan Pokok", wajib: "Simpanan Wajib", sukarela: "Simpanan Sukarela" };
const MAKS_JUMLAH = 1_000_000_000;
const MAKS_ANGGOTA_SEKALI = 1000;
const JENIS_RUTIN = ["wajib", "sukarela"];
const TANGGAL_POTONG = 21; // sama dengan angsuran pinjaman
const NAMA_BULAN = ["Januari", "Februari", "Maret", "April", "Mei", "Juni", "Juli", "Agustus", "September", "Oktober", "November", "Desember"];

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
        await tambahKolomJikaBelumAda("simpanan", "id_rutin", "INT NULL");
        // mulai/sampai/terisi = "YYYY-MM"; sampai NULL = masih berjalan, terisi = bulan terakhir yang sudah dibuatkan baris
        await connKopsas.query(
            `CREATE TABLE IF NOT EXISTS simpanan_rutin (
                id_rutin INT NOT NULL AUTO_INCREMENT PRIMARY KEY,
                kd_pelanggan VARCHAR(50) NOT NULL,
                nama VARCHAR(255) NULL,
                jenis VARCHAR(20) NOT NULL,
                jumlah DOUBLE NOT NULL DEFAULT 0,
                keterangan VARCHAR(255) NULL,
                mulai CHAR(7) NOT NULL,
                sampai CHAR(7) NULL,
                terisi CHAR(7) NULL,
                user_buat VARCHAR(255) NULL,
                tanggal_buat DATETIME NULL,
                user_ubah VARCHAR(255) NULL,
                tanggal_ubah DATETIME NULL,
                INDEX idx_rutin_pelanggan (kd_pelanggan, jenis)
            ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4`
        );
    })().catch((error) => {
        tabelSimpananSiap = null;
        throw error;
    });
    return tabelSimpananSiap;
}

const sekarangJakarta = () => moment().tz("Asia/Jakarta").format("YYYY-MM-DD HH:mm:ss");
// batas "sudah masuk": sampai akhir hari ini
const akhirHariIni = () => moment().tz("Asia/Jakarta").format("YYYY-MM-DD 23:59:59");
const bulanDari = (v: unknown) => moment.tz(String(v ?? ""), "YYYY-MM", true, "Asia/Jakarta");
const namaBulan = (bulan: string) => `${NAMA_BULAN[Number(bulan.slice(5)) - 1]} ${bulan.slice(0, 4)}`;
const bulanDepan = () => moment().tz("Asia/Jakarta").startOf("month").add(1, "month").format("YYYY-MM");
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

// buat baris bulanan setoran rutin yang belum ada, sampai bulan depan (dipanggil di dalam lock + transaksi)
const isiBarisRutin = async (connection: PoolConnection) => {
    const target = bulanDepan();
    const [rutin] = await connection.query<RowDataPacket[]>(
        `SELECT * FROM simpanan_rutin WHERE sampai IS NULL AND (terisi IS NULL OR terisi < ?) ORDER BY nama, id_rutin`, [target]
    );
    if (rutin.length === 0) return;

    const perBulan = new Map<string, RowDataPacket[]>();
    for (const r of rutin) {
        const bulan = r.terisi ? bulanDari(r.terisi).add(1, "month") : bulanDari(r.mulai);
        for (; bulan.format("YYYY-MM") <= target; bulan.add(1, "month")) {
            const kunci = bulan.format("YYYY-MM");
            perBulan.set(kunci, [...(perBulan.get(kunci) ?? []), r]);
        }
    }
    const sekarang = sekarangJakarta();
    for (const bulan of [...perBulan.keys()].sort()) {
        const waktu = `${bulan}-${TANGGAL_POTONG} 00:00:00`;
        const nomor = await generateNomorDokumen(connection, "simpanan", "no_simpanan", "SMP", waktu);
        await connection.query(
            `INSERT INTO simpanan (no_simpanan, tanggal, kd_pelanggan, nama, jenis, tipe, jumlah, keterangan, user_buat, tanggal_buat, id_rutin) VALUES ?`,
            [(perBulan.get(bulan) ?? []).map((r) => [
                nomor, waktu, r.kd_pelanggan, r.nama, r.jenis, "setor", r.jumlah,
                `${r.keterangan ? `${r.keterangan} · ` : ""}Rutin ${namaBulan(bulan)}`, r.user_buat, sekarang, r.id_rutin,
            ])]
        );
    }
    await connection.query(`UPDATE simpanan_rutin SET terisi = ? WHERE id_rutin IN (?)`, [target, rutin.map((r) => r.id_rutin)]);
}

// dipanggil sebelum membaca data: bulan baru terisi sendiri. Gagal mengisi tidak menggagalkan pembacaan.
const siapkanBulanRutin = async () => {
    let connection: PoolConnection | null = null;
    let dapatLock = false;
    try {
        const [perlu] = await connKopsas.query<RowDataPacket[]>(
            `SELECT 1 FROM simpanan_rutin WHERE sampai IS NULL AND (terisi IS NULL OR terisi < ?) LIMIT 1`, [bulanDepan()]
        );
        if (perlu.length === 0) return;
        connection = await connKopsas.getConnection();
        dapatLock = await ambilLock(connection);
        if (!dapatLock) return;
        await connection.beginTransaction();
        await isiBarisRutin(connection);
        await connection.commit();
    } catch (error) {
        await connection?.rollback().catch(() => {});
        console.error("Isi Simpanan Rutin Error:", error);
    } finally {
        if (connection) {
            if (dapatLock) await connection.query(`SELECT RELEASE_LOCK('kopsa_simpanan')`).catch(() => {});
            connection.release();
        }
    }
}

// (<=> karena id_rutin setoran biasa NULL; NOT (NULL = ..) akan ikut membuang baris itu dari saldo)
// baris yang ikut berubah saat 1 baris diubah/dihapus: setoran rutin = bulan itu dan seterusnya, lainnya = baris itu saja
const syaratBaris = (lama: RowDataPacket): { sql: string; params: unknown[] } => lama.id_rutin
    ? { sql: "(id_rutin <=> ? AND tanggal >= ?)", params: [lama.id_rutin, moment(lama.tanggal).tz("Asia/Jakarta").format("YYYY-MM-DD HH:mm:ss")] }
    : { sql: "(id_simpanan = ?)", params: [lama.id_simpanan] };

// saldo per anggota untuk 1 jenis (setoran yang belum tiba tidak dihitung), kecuali = baris yang sedang diubah/dihapus
const saldoJenis = async (connection: PoolConnection, kodeList: string[], jenis: string, kecuali?: { sql: string; params: unknown[] }) => {
    const [rows] = await connection.query<RowDataPacket[]>(
        `SELECT kd_pelanggan, SUM(CASE WHEN tipe = 'tarik' THEN -jumlah ELSE jumlah END) AS saldo
        FROM simpanan
        WHERE kd_pelanggan IN (?) AND jenis = ? AND (tipe = 'tarik' OR tanggal <= ?) ${kecuali ? `AND NOT ${kecuali.sql}` : ""}
        GROUP BY kd_pelanggan`,
        [kodeList, jenis, akhirHariIni(), ...(kecuali?.params ?? [])]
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
    idRutin: row.id_rutin ?? null,
});

// body { kdPelanggan?, tglDari?, tglSampai? } — riwayat transaksi, terbaru di atas (maks 5000)
export const getSimpananController = async (req: Request, res: Response) => {
    const { kdPelanggan, tglDari, tglSampai } = req.body ?? {};
    const formatTanggal = /^\d{4}-\d{2}-\d{2}$/;

    try {
        await siapkanTabelSimpanan();
        await siapkanBulanRutin();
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
        await siapkanBulanRutin();
        const [rows] = await connKopsas.query<RowDataPacket[]>(
            `SELECT kd_pelanggan,
                SUBSTRING_INDEX(GROUP_CONCAT(nama ORDER BY id_simpanan DESC SEPARATOR '\\n'), '\\n', 1) AS nama,
                SUM(CASE WHEN jenis = 'pokok' THEN (CASE WHEN tipe = 'tarik' THEN -jumlah ELSE jumlah END) ELSE 0 END) AS pokok,
                SUM(CASE WHEN jenis = 'wajib' THEN (CASE WHEN tipe = 'tarik' THEN -jumlah ELSE jumlah END) ELSE 0 END) AS wajib,
                SUM(CASE WHEN jenis = 'sukarela' THEN (CASE WHEN tipe = 'tarik' THEN -jumlah ELSE jumlah END) ELSE 0 END) AS sukarela,
                MAX(tanggal) AS terakhir
            FROM simpanan
            WHERE tanggal <= ? ${kdPelanggan ? "AND kd_pelanggan = ?" : ""}
            GROUP BY kd_pelanggan
            ORDER BY nama`,
            kdPelanggan ? [akhirHariIni(), String(kdPelanggan)] : [akhirHariIni()]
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

// body { bulan: "YYYY-MM" } — daftar setoran rutin bulan itu (urut nama) + anggota yang rutinnya masih berjalan
export const getSimpananRutinController = async (req: Request, res: Response) => {
    const bulan = bulanDari(req.body?.bulan);
    if (!bulan.isValid()) return res.status(400).json({ message: "Bulan tidak valid." });

    try {
        await siapkanTabelSimpanan();
        await siapkanBulanRutin();
        const [[rows], [aktif]] = await Promise.all([
            connKopsas.query<RowDataPacket[]>(
                `SELECT s.*, r.mulai AS rutin_mulai FROM simpanan s
                JOIN simpanan_rutin r ON r.id_rutin = s.id_rutin
                WHERE s.tanggal >= ? AND s.tanggal < ?
                ORDER BY s.nama, s.jenis`,
                [bulan.format("YYYY-MM-01"), bulan.clone().add(1, "month").format("YYYY-MM-01")]
            ),
            connKopsas.query<RowDataPacket[]>(`SELECT kd_pelanggan, jenis FROM simpanan_rutin WHERE sampai IS NULL`),
        ]);
        res.status(200).json({
            bulan: bulan.format("YYYY-MM"),
            data: rows.map((r) => ({ ...ubahKeKlien(r), rutinMulai: r.rutin_mulai })),
            aktif: aktif.map((r) => ({ kdPelanggan: String(r.kd_pelanggan), jenis: r.jenis })),
        });
    } catch (error) {
        console.error("Get Simpanan Rutin Error:", error);
        res.status(400).json({ message: "Terjadi kesalahan pada server" });
    }
}

// body { jenis: wajib|sukarela, mulaiBulan: "YYYY-MM", keterangan, items: [{ kdPelanggan, nama, jumlah }], userBuat, role }
// jumlah = setoran per bulan, berlanjut otomatis tiap bulan sampai dihapus
export const inputSimpananRutinController = async (req: Request, res: Response) => {
    const { jenis, mulaiBulan, keterangan, items, userBuat, role } = req.body ?? {};

    if (!JENIS_RUTIN.includes(jenis)) return res.status(400).json({ message: "Setoran rutin hanya untuk Simpanan Wajib & Sukarela." });
    const mulai = bulanDari(mulaiBulan).isValid() ? String(mulaiBulan) : "";
    if (!mulai) return res.status(400).json({ message: "Pilih bulan mulai." });
    if (mulai < sekarangJakarta().slice(0, 7) || mulai > bulanDepan()) return res.status(400).json({ message: "Mulai setoran rutin hanya bulan ini atau bulan depan." });
    const { daftar, salah } = bacaItems(items);
    if (salah) return res.status(400).json({ message: salah });

    let connection: PoolConnection | null = null;
    let dapatLock = false;
    try {
        await siapkanTabelSimpanan();
        const ditolak = await cekIzin(role, "simpanan.kelola");
        if (ditolak) return res.status(403).json({ message: ditolak });

        connection = await connKopsas.getConnection();
        dapatLock = await ambilLock(connection);
        if (!dapatLock) return res.status(503).json({ message: "Server sedang sibuk, silakan coba lagi." });

        // satu anggota hanya punya 1 setoran rutin per jenis di bulan yang sama
        const [ada] = await connection.query<RowDataPacket[]>(
            `SELECT kd_pelanggan, nama, jumlah, mulai, tanggal_buat >= ? AS baru FROM simpanan_rutin
            WHERE jenis = ? AND kd_pelanggan IN (?) AND (sampai IS NULL OR sampai >= ?)`,
            [moment().tz("Asia/Jakarta").subtract(1, "minute").format("YYYY-MM-DD HH:mm:ss"), jenis, [...daftar.keys()], mulai]
        );
        // anti dobel: input yang sama dikirim ulang dalam 1 menit
        if (ada.length === daftar.size && ada.every((r) => Number(r.baru) === 1 && r.mulai === mulai && Number(r.jumlah) === daftar.get(String(r.kd_pelanggan))?.jumlah)) {
            return res.status(200).json({ message: `Setoran rutin ${NAMA_JENIS[jenis]} sudah tersimpan.` });
        }
        if (ada.length > 0) {
            const nama = ada.slice(0, 3).map((r) => r.nama || r.kd_pelanggan).join(", ");
            return res.status(400).json({ message: `${nama}${ada.length > 3 ? ` dan ${ada.length - 3} lainnya` : ""} sudah punya setoran rutin ${NAMA_JENIS[jenis]}. Ubah nominalnya di tab Setoran Rutin.` });
        }

        await connection.beginTransaction();
        const sekarang = sekarangJakarta();
        await connection.query(
            `INSERT INTO simpanan_rutin (kd_pelanggan, nama, jenis, jumlah, keterangan, mulai, user_buat, tanggal_buat) VALUES ?`,
            [[...daftar.values()].map((d) => [d.kode, d.nama || null, jenis, d.jumlah, teks(keterangan, 200) || null, mulai, teks(userBuat) || null, sekarang])]
        );
        await isiBarisRutin(connection);
        await connection.commit();

        const pertama = [...daftar.values()][0];
        res.status(200).json({
            message: `Setoran rutin ${NAMA_JENIS[jenis]} ${daftar.size === 1 ? pertama.nama || pertama.kode : `${daftar.size} anggota`} mulai ${namaBulan(mulai)} tersimpan.`,
        });
    } catch (error) {
        await connection?.rollback().catch(() => {});
        console.error("Input Simpanan Rutin Error:", error);
        res.status(400).json({ message: "Terjadi kesalahan pada server" });
    } finally {
        if (connection) {
            if (dapatLock) await connection.query(`SELECT RELEASE_LOCK('kopsa_simpanan')`).catch(() => {});
            connection.release();
        }
    }
}

// anggota & jumlah dari form; satu anggota hanya sekali per input
const bacaItems = (items: unknown): { daftar: Map<string, { kode: string; nama: string; jumlah: number }>; salah?: string } => {
    const daftar = new Map<string, { kode: string; nama: string; jumlah: number }>();
    if (!Array.isArray(items) || items.length === 0) return { daftar, salah: "Pilih minimal 1 anggota." };
    if (items.length > MAKS_ANGGOTA_SEKALI) return { daftar, salah: `Maksimal ${MAKS_ANGGOTA_SEKALI} anggota sekali simpan.` };
    for (const item of items) {
        const kode = teks(item?.kdPelanggan, 50);
        const jumlah = jumlahValid(item?.jumlah);
        if (!kode) return { daftar, salah: "Kode anggota wajib diisi." };
        if (!jumlah) return { daftar, salah: `Jumlah untuk ${teks(item?.nama) || kode} harus lebih dari 0.` };
        if (daftar.has(kode)) return { daftar, salah: `${teks(item?.nama) || kode} tercantum lebih dari sekali.` };
        daftar.set(kode, { kode, nama: teks(item?.nama), jumlah });
    }
    return { daftar };
}

// body { tanggal, jenis, tipe, keterangan, items: [{ kdPelanggan, nama, jumlah }], userBuat, role }
export const inputSimpananController = async (req: Request, res: Response) => {
    const { tanggal, jenis, tipe, keterangan, items, userBuat, role } = req.body ?? {};

    if (!JENIS_SIMPANAN.includes(jenis)) return res.status(400).json({ message: "Jenis simpanan tidak valid." });
    if (!TIPE_SIMPANAN.includes(tipe)) return res.status(400).json({ message: "Pilih setor atau tarik." });
    const waktu = tanggalDari(tanggal);
    if (!waktu) return res.status(400).json({ message: "Tanggal tidak valid." });
    const { daftar, salah } = bacaItems(items);
    if (salah) return res.status(400).json({ message: salah });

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
            WHERE jenis = ? AND tipe = ? AND DATE(tanggal) = DATE(?) AND id_rutin IS NULL AND tanggal_buat >= ?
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

// body { idSimpanan, tanggal, jumlah, keterangan, userUbah, role } — ubah 1 baris (anggota, jenis & tipe tetap).
// Setoran rutin: hanya jumlah yang berubah, untuk bulan itu dan seterusnya.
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
        const saldo = (await saldoJenis(connection, [String(lama.kd_pelanggan)], lama.jenis, syaratBaris(lama))).get(String(lama.kd_pelanggan)) ?? 0;
        const syarat = syaratBaris(lama);
        const [[masuk]] = await connection.query<RowDataPacket[]>(`SELECT COUNT(*) AS n FROM simpanan WHERE ${syarat.sql} AND tanggal <= ?`, [...syarat.params, akhirHariIni()]);
        const kali = lama.id_rutin ? Number(masuk.n) : String(tanggal) <= akhirHariIni().slice(0, 10) ? 1 : 0;
        const saldoBaru = saldo + (lama.tipe === "tarik" ? -nilai : nilai * kali);
        if (saldoBaru < 0) {
            return res.status(400).json({ message: `Saldo ${NAMA_JENIS[lama.jenis]} ${lama.nama || lama.kd_pelanggan} akan minus (${formatRupiah(saldoBaru)}).` });
        }

        if (lama.id_rutin) {
            const mulai = moment(lama.tanggal).tz("Asia/Jakarta").format("YYYY-MM");
            await connection.beginTransaction();
            await connection.query(`UPDATE simpanan SET jumlah = ?, user_ubah = ?, tanggal_ubah = ? WHERE ${syarat.sql}`, [nilai, teks(userUbah) || null, sekarangJakarta(), ...syarat.params]);
            await connection.query(`UPDATE simpanan_rutin SET jumlah = ?, user_ubah = ?, tanggal_ubah = ? WHERE id_rutin = ?`, [nilai, teks(userUbah) || null, sekarangJakarta(), lama.id_rutin]);
            await connection.commit();
            return res.status(200).json({ message: `Setoran rutin ${lama.nama || lama.kd_pelanggan} menjadi ${formatRupiah(nilai)} mulai ${namaBulan(mulai)}.` });
        }

        // jam lama dipertahankan, hanya tanggal yang diganti
        const jamLama = moment(lama.tanggal).tz("Asia/Jakarta").format("HH:mm:ss");
        await connection.query(
            `UPDATE simpanan SET tanggal = ?, jumlah = ?, keterangan = ?, user_ubah = ?, tanggal_ubah = ? WHERE id_simpanan = ?`,
            [`${tanggal} ${jamLama}`, nilai, teks(keterangan) || null, teks(userUbah) || null, sekarangJakarta(), idSimpanan]
        );
        res.status(200).json({ message: `Simpanan ${lama.no_simpanan} (${lama.nama || lama.kd_pelanggan}) berhasil diubah.` });
    } catch (error) {
        await connection?.rollback().catch(() => {});
        console.error("Update Simpanan Error:", error);
        res.status(400).json({ message: "Terjadi kesalahan pada server" });
    } finally {
        if (connection) {
            if (dapatLock) await connection.query(`SELECT RELEASE_LOCK('kopsa_simpanan')`).catch(() => {});
            connection.release();
        }
    }
}

// body { idSimpanan, role } — setoran rutin: bulan itu dan seterusnya ikut terhapus, bulan sebelumnya tetap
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
            const saldo = (await saldoJenis(connection, [String(lama.kd_pelanggan)], lama.jenis, syaratBaris(lama))).get(String(lama.kd_pelanggan)) ?? 0;
            if (saldo < 0) {
                return res.status(400).json({ message: `Setoran tidak bisa dihapus: saldo ${NAMA_JENIS[lama.jenis]} ${lama.nama || lama.kd_pelanggan} akan minus. Hapus penarikannya dulu.` });
            }
        }

        if (lama.id_rutin) {
            const syarat = syaratBaris(lama);
            const bulan = moment(lama.tanggal).tz("Asia/Jakarta").format("YYYY-MM");
            await connection.beginTransaction();
            await connection.query(`DELETE FROM simpanan WHERE ${syarat.sql}`, syarat.params);
            await connection.query(`UPDATE simpanan_rutin SET sampai = ? WHERE id_rutin = ?`, [bulanDari(bulan).subtract(1, "month").format("YYYY-MM"), lama.id_rutin]);
            await connection.query(`DELETE FROM simpanan_rutin WHERE id_rutin = ? AND sampai < mulai`, [lama.id_rutin]);
            await connection.commit();
            return res.status(200).json({ message: `Setoran rutin ${NAMA_JENIS[lama.jenis]} ${lama.nama || lama.kd_pelanggan} dihapus mulai ${namaBulan(bulan)}.` });
        }

        await connection.query(`DELETE FROM simpanan WHERE id_simpanan = ?`, [idSimpanan]);
        res.status(200).json({ message: `Simpanan ${lama.no_simpanan} (${lama.nama || lama.kd_pelanggan}) berhasil dihapus.` });
    } catch (error) {
        await connection?.rollback().catch(() => {});
        console.error("Delete Simpanan Error:", error);
        res.status(400).json({ message: "Terjadi kesalahan pada server" });
    } finally {
        if (connection) {
            if (dapatLock) await connection.query(`SELECT RELEASE_LOCK('kopsa_simpanan')`).catch(() => {});
            connection.release();
        }
    }
}
