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
    // JSON hak akses menu & aksi per role (Kasir/Pengawas/Anggota); "" = bawaan aplikasi
    hakAkses: "",
    satuTabAdmin: "1",
    // pilihan satuan di form item (dipisah koma)
    daftarSatuan: "pcs,pack,kg,liter,dus,sachet",
    // metode yang bisa dipilih: kasir 1 Tunai, 2 Kredit, 3 QRIS; pembelian 1 Tunai, 2 Transfer
    metodeAktif: "1,2,3",
    metodePembelianAktif: "1,2",
    // jenis pinjaman yang sedang ditutup sementara (dipisah koma, mis. "kredit_barang,kasbon"); "" = semua buka
    pinjamanTutup: "",
    pesanTutupPinjaman: "",
    // kasbon di atas nilai ini tidak bisa diajukan anggota sendiri, harus lewat petugas (izin kasbon.kelola); "" = tanpa batas
    batasKasbonAnggota: "100000",
    // simpanan wajib yang dipotong dari gaji tiap bulan (rupiah, sama untuk semua anggota); "" = belum diatur
    simpananWajibBulanan: "",
    // pilihan jenis di Tagihan Pulsa (dipisah koma)
    jenisPulsa: "Pulsa / Data,Token Listrik,Tag. HP,Tag. Wifi,Tag. Internet",
    // penanda tangan laporan Rekap Tagihan Koperasi (nama kosong = garis untuk ditulis tangan)
    ttdKoperasiNama: "",
    ttdKoperasiJabatan: "Ka. Koperasi",
    ttdHrdNama: "",
    ttdHrdJabatan: "Ka. HRD",
};

// izin aksi bawaan per role (sama dengan HAK_AKSES_BAWAAN di frontend `lib/roleAccess.ts`). Admin selalu boleh.
const AKSI_BAWAAN: Record<string, string[]> = {
    Kasir: [
        "item.tambah", "item.edit", "item.hapus", "supplier.tambah", "supplier.edit",
        "penjualan.edit", "penjualan.hapus", "kasir.editStok", "order.proses",
        "preOrder.kelola", "preOrder.proses", "preOrder.atasNama", "laporan.kasir",
    ],
    Pengawas: ["pelanggan.kelola", "laporan.rugiLaba", "laporan.kasir", "laporan.semuaPelanggan"],
    Anggota: [],
};

// simpan_pinjam sudah dihapus dari sistem; sisa "simpan_pinjam" di nilai tersimpan dibuang saat disimpan
const JENIS_PINJAMAN_DIATUR = ["kredit_barang", "kasbon", "sukarela"];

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
        .map(([kunci, nilai]) => [kunci, String(nilai ?? "").trim()] as const)
        .map(([kunci, nilai]) => [kunci, kunci === "pinjamanTutup" ? nilai.split(",").filter((j) => j && j !== "simpan_pinjam").join(",") : nilai] as const);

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
        if (kunci === "pinjamanTutup" && nilai !== "" && nilai.split(",").some((j) => !JENIS_PINJAMAN_DIATUR.includes(j))) {
            return res.status(400).json({ message: "Jenis pinjaman tidak valid" });
        }
        if (kunci === "simpananWajibBulanan" && nilai !== "" && !(Number.isInteger(Number(nilai)) && Number(nilai) >= 0 && Number(nilai) <= 100_000_000)) {
            return res.status(400).json({ message: "Simpanan wajib per bulan tidak valid" });
        }
        if (kunci === "batasKasbonAnggota" && nilai !== "" && !(Number.isInteger(Number(nilai)) && Number(nilai) >= 1 && Number(nilai) <= 100_000_000)) {
            return res.status(400).json({ message: "Batas kasbon anggota tidak valid" });
        }
        if (kunci === "satuTabAdmin" && !["0", "1"].includes(nilai)) return res.status(400).json({ message: "Pengaturan tab Admin tidak valid" });
        if (kunci === "daftarSatuan" && nilai.split(",").filter((s) => s.trim()).length === 0) {
            return res.status(400).json({ message: "Minimal harus ada 1 satuan" });
        }
        if (kunci === "jenisPulsa" && nilai.split(",").filter((s) => s.trim()).length === 0) {
            return res.status(400).json({ message: "Minimal harus ada 1 jenis tagihan pulsa" });
        }
        if (kunci === "metodeAktif" || kunci === "metodePembelianAktif") {
            const pilihan = kunci === "metodeAktif" ? ["1", "2", "3"] : ["1", "2"];
            const daftar = nilai.split(",");
            if (daftar.length === 0 || daftar.some((m) => !pilihan.includes(m))) {
                return res.status(400).json({ message: "Minimal 1 metode pembayaran harus aktif" });
            }
        }
        if (nilai.length > (kunci === "hakAkses" ? 20000 : 255)) return res.status(400).json({ message: "Isian pengaturan terlalu panjang" });
    }
    // metode bawaan kasir harus salah satu metode yang aktif
    const nilaiBaru = Object.fromEntries(baris) as Partial<Pengaturan>;
    const sekarangTersimpan = await ambilPengaturan();
    const metodeAktif = (nilaiBaru.metodeAktif ?? sekarangTersimpan.metodeAktif).split(",");
    const metodeDefault = nilaiBaru.metodeDefault ?? sekarangTersimpan.metodeDefault;
    if (!metodeAktif.includes(metodeDefault)) {
        return res.status(400).json({ message: "Metode bawaan kasir harus salah satu metode yang aktif" });
    }

    // halaman pengaturan mengirim semua isian; yang disimpan & dicatat di log hanya yang nilainya berubah
    const berubah = baris.filter(([kunci, nilai]) => sekarangTersimpan[kunci as KunciPengaturan] !== nilai);
    res.locals.pengaturanBerubah = berubah.map(([kunci]) => kunci);
    if (berubah.length === 0) return res.status(200).json({ message: "Tidak ada pengaturan yang berubah" });

    try {
        await siapkanTabelPengaturan();
        const sekarang = moment().tz("Asia/Jakarta").format("YYYY-MM-DD HH:mm:ss");
        await connKopsas.query(
            `INSERT INTO pengaturan (kunci, nilai, user_ubah, tanggal_ubah) VALUES ?
            ON DUPLICATE KEY UPDATE nilai = VALUES(nilai), user_ubah = VALUES(user_ubah), tanggal_ubah = VALUES(tanggal_ubah)`,
            [berubah.map(([kunci, nilai]) => [kunci, nilai, userUbah ?? null, sekarang])]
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
// role = dari token login. Mengembalikan pesan penolakan, atau null kalau boleh.
export const cekBatasUbah = async (
    jenis: keyof typeof TABEL_TRANSAKSI,
    id: string,
    role?: string,
    tanggalBaru?: string,
): Promise<string | null> => {
    if (role === "Admin") return null;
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

const NAMA_AKSI: Record<string, string> = {
    "item.tambah": "menambah item", "item.edit": "mengubah item", "item.hapus": "menghapus item",
    "supplier.tambah": "menambah supplier", "supplier.edit": "mengubah supplier",
    "pelanggan.kelola": "mengubah data pelanggan",
    "penjualan.edit": "mengubah penjualan", "penjualan.hapus": "menghapus penjualan",
    "kasir.ubahTanggal": "mengubah tanggal transaksi", "kasir.editStok": "mengubah stok dari kasir",
    "order.proses": "memproses order belanja",
    "pembelian.edit": "mengubah pembelian", "pembelian.hapus": "menghapus pembelian",
    "son.edit": "mengubah SON", "son.hapus": "menghapus SON",
    "preOrder.kelola": "mengelola pre order", "preOrder.proses": "memproses pesanan pre order",
    "preOrder.atasNama": "menginput pesanan atas nama anggota",
    "kasbon.kelola": "menginput kasbon atas nama anggota & mengubah kasbon anggota",
    "pinjaman.proses": "menyetujui / menolak pengajuan pinjaman",
    "simpanan.kelola": "menginput, mengubah & menghapus simpanan anggota",
    "titipan.kelola": "menyimpan & menghapus titipan dana",
    "pulsa.kelola": "mencatat, mengubah & menghapus transaksi tagihan pulsa",
    "bon.kirim": "mengirim & menghapus bon koperasi di payroll",
    "forkis.kelola": "menambah, mengubah & menghapus potongan Forkis",
};

// izin aksi per role (menu Pengaturan → Hak Akses). Admin selalu boleh. role = dari token login.
// Mengembalikan pesan penolakan, atau null kalau boleh.
export const cekIzin = async (role: string | undefined, aksi: string): Promise<string | null> => {
    if (!role) return "Anda tidak punya izin untuk tindakan ini.";
    if (role === "Admin") return null;
    const { hakAkses } = await ambilPengaturan();
    let daftar = AKSI_BAWAAN[role] ?? [];
    try {
        const data = hakAkses ? JSON.parse(hakAkses) : null;
        // Anggota tidak bisa diatur (selalu bawaan), sama dengan frontend
        if (role !== "Anggota" && Array.isArray(data?.[role]?.aksi)) daftar = data[role].aksi;
    } catch {
        // JSON rusak: pakai bawaan
    }
    if (daftar.includes(aksi)) return null;
    return `Anda (${role}) tidak punya izin ${NAMA_AKSI[aksi] ?? aksi}. Hubungi Admin untuk mengubah hak akses.`;
};

// logo koperasi (data URL gambar kecil, dikecilkan di browser sebelum dikirim). Disimpan terpisah dari
// pengaturan lain agar /get-pengaturan tetap ringan. "" = logo bawaan aplikasi.
let cacheLogo: { data: string; waktu: number } | null = null;

export const getLogoController = async (req: Request, res: Response) => {
    try {
        if (!cacheLogo || Date.now() - cacheLogo.waktu > UMUR_CACHE_MS) {
            await siapkanTabelPengaturan();
            const [rows] = await connKopsas.query<RowDataPacket[]>(`SELECT nilai FROM pengaturan WHERE kunci = 'logo'`);
            cacheLogo = { data: String(rows[0]?.nilai ?? ""), waktu: Date.now() };
        }
        res.status(200).json({ logo: cacheLogo.data });
    } catch (error) {
        console.error("Ambil logo error:", error);
        res.status(400).json({ message: "Terjadi kesalahan pada server" });
    }
};

export const inputLogoController = async (req: Request, res: Response) => {
    const { logo, userUbah } = req.body as { logo?: string; userUbah?: string };
    const nilai = String(logo ?? "");
    if (nilai !== "" && !/^data:image\/(png|jpeg|webp);base64,[A-Za-z0-9+/=]+$/.test(nilai)) {
        return res.status(400).json({ message: "File logo harus gambar PNG, JPG, atau WEBP" });
    }
    if (nilai.length > 60000) return res.status(400).json({ message: "Ukuran logo terlalu besar" });

    try {
        await siapkanTabelPengaturan();
        const sekarang = moment().tz("Asia/Jakarta").format("YYYY-MM-DD HH:mm:ss");
        await connKopsas.query(
            `INSERT INTO pengaturan (kunci, nilai, user_ubah, tanggal_ubah) VALUES ('logo', ?, ?, ?)
            ON DUPLICATE KEY UPDATE nilai = VALUES(nilai), user_ubah = VALUES(user_ubah), tanggal_ubah = VALUES(tanggal_ubah)`,
            [nilai, userUbah ?? null, sekarang]
        );
        cacheLogo = null;
        res.status(200).json({ message: nilai ? "Logo berhasil disimpan" : "Logo dikembalikan ke bawaan" });
    } catch (error) {
        console.error("Simpan logo error:", error);
        res.status(400).json({ message: "Terjadi kesalahan pada server" });
    }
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

// tutup sementara pengajuan pinjaman per jenis (menu Pengaturan → Aturan Transaksi). null = boleh mengajukan.
export const cekPinjamanBuka = async (jenis: string, namaJenis: string): Promise<string | null> => {
    const p = await ambilPengaturan();
    if (!p.pinjamanTutup.split(",").includes(jenis)) return null;
    return p.pesanTutupPinjaman || `Pengajuan ${namaJenis} sedang ditutup sementara.`;
};

// kasbon di atas batas harus lewat petugas (izin kasbon.kelola). jumlahLama = pengajuan yang sedang diedit
// (nominal dari petugas boleh dipertahankan / diturunkan pemiliknya).
export const cekBatasKasbon = async (role: string | undefined, jumlah: number, jumlahLama = 0): Promise<string | null> => {
    const batas = Number((await ambilPengaturan()).batasKasbonAnggota) || 0;
    if (!batas || jumlah <= batas || jumlah <= jumlahLama) return null;
    if (!(await cekIzin(role, "kasbon.kelola"))) return null;
    return `Kasbon di atas Rp ${batas.toLocaleString("id-ID")} silakan hubungi petugas koperasi.`;
};
