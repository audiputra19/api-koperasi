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
    // "" = tanpa batas, "0" = hanya hari ini, N = sampai N hari ke belakang (khusus selain Admin)
    batasEditHari: "",
    hariKedaluwarsa: "7",
    belanjaBuka: "1",
    pesanTutup: "",
    jamBuka: "",
    jamTutup: "",
    // JSON hak akses menu per role (Kasir/Pengawas/Anggota); "" = bawaan aplikasi
    hakAkses: "",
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
        if (kunci === "batasEditHari" && nilai !== "" && !(Number.isInteger(Number(nilai)) && Number(nilai) >= 0 && Number(nilai) <= 365)) {
            return res.status(400).json({ message: "Batas edit transaksi tidak valid" });
        }
        if (kunci === "hariKedaluwarsa" && !(Number.isInteger(Number(nilai)) && Number(nilai) >= 1 && Number(nilai) <= 365)) {
            return res.status(400).json({ message: "Batas hari kedaluwarsa harus 1 sampai 365" });
        }
        if (kunci === "belanjaBuka" && !["0", "1"].includes(nilai)) return res.status(400).json({ message: "Status belanja tidak valid" });
        if ((kunci === "jamBuka" || kunci === "jamTutup") && nilai !== "" && !/^([01]\d|2[0-3]):[0-5]\d$/.test(nilai)) {
            return res.status(400).json({ message: "Format jam harus JJ:MM" });
        }
        if (kunci === "hakAkses" && nilai !== "") {
            try {
                if (typeof JSON.parse(nilai) !== "object") throw new Error();
            } catch {
                return res.status(400).json({ message: "Data hak akses tidak valid" });
            }
        }
        if (nilai.length > (kunci === "hakAkses" ? 5000 : 255)) return res.status(400).json({ message: "Isian pengaturan terlalu panjang" });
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

const TABEL_TRANSAKSI = {
    kasir: { tabel: "kasir", kolom: "id_transaksi", nama: "penjualan" },
    pembelian: { tabel: "pembelian", kolom: "id_transaksi", nama: "pembelian" },
    son: { tabel: "son", kolom: "id_son", nama: "SON" },
} as const;

// batas edit/hapus transaksi untuk selain Admin (menu Pengaturan → Aturan Transaksi).
// role tidak dikirim (klien lama) = tidak dicek. Mengembalikan pesan penolakan, atau null kalau boleh.
export const cekBatasUbah = async (
    jenis: keyof typeof TABEL_TRANSAKSI,
    id: string,
    role?: string,
    tanggalBaru?: string,
): Promise<string | null> => {
    if (!role || role === "Admin") return null;
    const { batasEditHari } = await ambilPengaturan();
    if (batasEditHari === "") return null;

    const hari = Number(batasEditHari);
    const tanggalMinimal = moment().tz("Asia/Jakarta").startOf("day").subtract(hari, "days");
    const teksBatas = hari === 0 ? "hari ini" : `${hari} hari terakhir`;
    const { tabel, kolom, nama } = TABEL_TRANSAKSI[jenis];

    const [rows] = await connKopsas.query<RowDataPacket[]>(
        `SELECT tanggal FROM ${tabel} WHERE ${kolom} = ?`, [id]
    );
    const tanggalLama = rows[0]?.tanggal;
    if (tanggalLama && moment(tanggalLama).tz("Asia/Jakarta").isBefore(tanggalMinimal)) {
        return `Transaksi ${nama} ini sudah lewat batas ubah (${teksBatas}). Hubungi Admin untuk mengubah atau menghapusnya.`;
    }
    if (tanggalBaru && moment.tz(tanggalBaru, "Asia/Jakarta").isBefore(tanggalMinimal)) {
        return `Tanggal transaksi hanya boleh ${teksBatas}. Hubungi Admin untuk tanggal yang lebih lama.`;
    }
    return null;
};

// buka/tutup order belanja anggota (menu Pengaturan → Aturan Transaksi). null = boleh order.
export const cekBelanjaBuka = async (): Promise<string | null> => {
    const p = await ambilPengaturan();
    if (p.belanjaBuka === "0") {
        return p.pesanTutup || "Belanja online sedang ditutup sementara.";
    }
    if (p.jamBuka && p.jamTutup) {
        const jam = moment().tz("Asia/Jakarta").format("HH:mm");
        const buka = p.jamBuka <= p.jamTutup
            ? jam >= p.jamBuka && jam < p.jamTutup
            : jam >= p.jamBuka || jam < p.jamTutup; // melewati tengah malam
        if (!buka) return `Order belanja hanya bisa pukul ${p.jamBuka}–${p.jamTutup} WIB.`;
    }
    return null;
};
