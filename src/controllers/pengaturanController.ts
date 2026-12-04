import { Request, Response } from "express";
import connKopsas from "../config/db/kopsas";
import { RowDataPacket } from "mysql2";
import moment from "moment-timezone";

// nilai bawaan = isi yang dulu tertulis langsung di kode
export const PENGATURAN_BAWAAN = {
    namaKoperasi: "KOPERASI KONSUMEN KARYAWAN SARANDI KARYA NUGRAHA",
    alamat: "KOMPLEK SENTRIS BLOK E NO 8",
    telepon1: "0266-218444",
    telepon2: "0266-218555",
    pesanStruk: "Terima kasih atas kunjungan Anda",
    ukuranStruk: "80",
    tanggalResetLimit: "21",
    metodeDefault: "2",
};

export type Pengaturan = typeof PENGATURAN_BAWAAN;
type KunciPengaturan = keyof Pengaturan;

const DAFTAR_KUNCI = Object.keys(PENGATURAN_BAWAAN) as KunciPengaturan[];

let tabelPengaturanSiap: Promise<void> | null = null;
const siapkanTabelPengaturan = () => {
    tabelPengaturanSiap ??= (async () => {
        await connKopsas.query(
            `CREATE TABLE IF NOT EXISTS pengaturan (
                kunci VARCHAR(50) NOT NULL PRIMARY KEY,
                nilai TEXT NULL,
                user_ubah VARCHAR(255) NULL,
                tanggal_ubah DATETIME NULL
            ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4`
        );
    })().catch((error) => {
        tabelPengaturanSiap = null;
        throw error;
    });
    return tabelPengaturanSiap;
};

// disimpan sebentar di memori agar tiap transaksi kasir tidak query ulang
let cache: { data: Pengaturan; waktu: number } | null = null;
const UMUR_CACHE_MS = 60_000;

export const ambilPengaturan = async (): Promise<Pengaturan> => {
    if (cache && Date.now() - cache.waktu < UMUR_CACHE_MS) return cache.data;
    try {
        await siapkanTabelPengaturan();
        const [rows] = await connKopsas.query<RowDataPacket[]>(`SELECT kunci, nilai FROM pengaturan`);
        const data: Pengaturan = { ...PENGATURAN_BAWAAN };
        for (const row of rows) {
            if (DAFTAR_KUNCI.includes(row.kunci) && row.nilai !== null) {
                data[row.kunci as KunciPengaturan] = String(row.nilai);
            }
        }
        cache = { data, waktu: Date.now() };
        return data;
    } catch (error) {
        console.error("Gagal membaca pengaturan:", error);
        return cache?.data ?? { ...PENGATURAN_BAWAAN };
    }
};

// periode limit belanja: tanggal reset s/d sehari sebelum tanggal reset bulan berikutnya (Asia/Jakarta)
export const periodeLimitBelanja = async () => {
    const pengaturan = await ambilPengaturan();
    const tglReset = Math.min(28, Math.max(1, Number(pengaturan.tanggalResetLimit) || 21));
    const hariIni = moment().tz("Asia/Jakarta");
    const awal = (hariIni.date() >= tglReset ? hariIni.clone() : hariIni.clone().subtract(1, "month")).date(tglReset).startOf("day");
    const akhir = awal.clone().add(1, "month").subtract(1, "day").endOf("day");
    return {
        awal: awal.format("YYYY-MM-DD HH:mm:ss"),
        akhir: akhir.format("YYYY-MM-DD HH:mm:ss"),
    };
};

export const getPengaturanController = async (req: Request, res: Response) => {
    try {
        const data = await ambilPengaturan();
        await siapkanTabelPengaturan();
        const [rows] = await connKopsas.query<RowDataPacket[]>(
            `SELECT user_ubah AS userUbah, tanggal_ubah AS tanggalUbah
            FROM pengaturan
            WHERE tanggal_ubah IS NOT NULL
            ORDER BY tanggal_ubah DESC
            LIMIT 1`
        );
        res.status(200).json({ data, terakhirDiubah: rows[0] ?? null });
    } catch (error) {
        res.status(400).json({ message: "Terjadi kesalahan pada server" });
    }
};

export const inputPengaturanController = async (req: Request, res: Response) => {
    const { pengaturan, userUbah } = req.body as { pengaturan?: Partial<Record<string, unknown>>; userUbah?: string };

    if (!pengaturan || typeof pengaturan !== "object") {
        return res.status(400).json({ message: "Data pengaturan tidak valid" });
    }

    const baris = Object.entries(pengaturan)
        .filter(([kunci]) => DAFTAR_KUNCI.includes(kunci as KunciPengaturan))
        .map(([kunci, nilai]) => [kunci, String(nilai ?? "").trim()] as const);

    if (baris.length === 0) {
        return res.status(400).json({ message: "Tidak ada pengaturan yang disimpan" });
    }

    for (const [kunci, nilai] of baris) {
        if (kunci === "namaKoperasi" && !nilai) return res.status(400).json({ message: "Nama koperasi wajib diisi" });
        if (kunci === "tanggalResetLimit" && !(Number.isInteger(Number(nilai)) && Number(nilai) >= 1 && Number(nilai) <= 28)) {
            return res.status(400).json({ message: "Tanggal reset limit harus 1 sampai 28" });
        }
        if (kunci === "ukuranStruk" && !["58", "80"].includes(nilai)) return res.status(400).json({ message: "Ukuran kertas struk tidak valid" });
        if (kunci === "metodeDefault" && !["1", "2", "3"].includes(nilai)) return res.status(400).json({ message: "Metode pembayaran tidak valid" });
        if (nilai.length > 255) return res.status(400).json({ message: "Isian pengaturan terlalu panjang" });
    }

    try {
        await siapkanTabelPengaturan();
        const sekarang = moment().tz("Asia/Jakarta").format("YYYY-MM-DD HH:mm:ss");
        await connKopsas.query(
            `INSERT INTO pengaturan (kunci, nilai, user_ubah, tanggal_ubah) VALUES ?
            ON DUPLICATE KEY UPDATE nilai = VALUES(nilai), user_ubah = VALUES(user_ubah), tanggal_ubah = VALUES(tanggal_ubah)`,
            [baris.map(([kunci, nilai]) => [kunci, nilai, userUbah ?? null, sekarang])]
        );
        cache = null;
        res.status(200).json({ message: "Pengaturan berhasil disimpan" });
    } catch (error) {
        console.error("Simpan pengaturan error:", error);
        res.status(400).json({ message: "Terjadi kesalahan pada server" });
    }
};
