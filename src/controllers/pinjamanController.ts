import { Request, Response } from "express";
import { CustomRequest } from "../types/customRequest";
import connKopsas from "../config/db/kopsas";
import { ResultSetHeader, RowDataPacket } from "mysql2";
import { PoolConnection } from "mysql2/promise";
import moment from "moment-timezone";
import connPayroll from "../config/db/payroll";
import { generateNomorDokumen, tambahKolomJikaBelumAda } from "./kasirController";
import { cekBatasKasbon, cekIzin, cekPinjamanBuka } from "./pengaturanController";

// Pinjaman (formulir pinjaman dana koperasi). Simpan Pinjam (simpan_pinjam, No. ../SP/..) sudah dihapus dari sistem:
// pengajuan baru ditolak dan data lama tidak ditampilkan (tetap ada di tabel).
// - kredit_barang (No. 0001/KB/KOPSA/MM/YY): bagi hasil flat 2,25% per bulan
// Bagi hasil flat = persen × jumlah pinjaman, sama setiap bulan (kolom DB tetap bernama bunga_*). Pengajuan masuk status
// "menunggu" (pemohon masih bisa edit/batal), lalu disetujui/ditolak (izin "pinjaman.proses", Admin selalu boleh).
// Status karyawan, divisi, tahun masuk diambil dari payroll (dt_karyawan ST_KERJA, BAGIAN, TG_MASUK).
// Tanda tangan digital pemohon & penyetuju disimpan sebagai data URL PNG (hanya dikirim saat ambil 1 pengajuan).
//
// Angsuran: tanggal acc (tanggal_proses, bisa diubah Admin) tgl 1-20 → angsuran pertama bulan itu, tgl 21+ → bulan berikutnya.
// Angsuran bulan X dianggap terbayar mulai tanggal 21 bulan X (potong gaji periode 21-20). Pembayaran tidak dicatat terpisah.
// Maksimal 2 pinjaman berjalan PER JENIS (menunggu + disetujui yang belum lunas). Kalau sudah 2, pengajuan baru wajib
// top up salah satu pinjaman yang angsurannya sudah ≥ 50%: sisa pokok pinjaman lama dipotong dari pencairan pinjaman baru
// (diterima = jumlah - sisa pokok), dan saat pinjaman baru disetujui pinjaman lama berstatus "lunas" (lunas_oleh = no. baru).
// Rumus yang sama ada di frontend (koperasi-next-app src/features/pinjaman/simulasi.ts) — kalau mengubah aturan, ubah keduanya.

// aturan per jenis:
// - maksJumlah, maksLama (bulan), maksBerjalan (menunggu + disetujui belum lunas), topup (boleh top up saat penuh)
// - sederhana: formulir hanya jumlah, keterangan (+ lama); data karyawan tidak wajib
// - ttdPemohon: tanda tangan pemohon wajib (kasbon tidak)
// - kasbon: 1x per minggu (Senin-Minggu), hanya bisa diajukan Senin-Kamis (Admin Senin-Jumat), 1x angsuran
// - kasbon & sukarela tanpa bagi hasil
type AturanJenis = {
    kode: string; nama: string; maksJumlah: number; maksLama: number; maksBerjalan: number;
    topup: boolean; sederhana: boolean; ttdPemohon: boolean; mingguan: boolean;
};
export const JENIS_PINJAMAN: Record<string, AturanJenis> = {
    kredit_barang: { kode: "KB", nama: "Kredit Barang", maksJumlah: 10_000_000, maksLama: 12, maksBerjalan: 2, topup: true, sederhana: false, ttdPemohon: true, mingguan: false },
    kasbon: { kode: "KS", nama: "Kasbon Mingguan", maksJumlah: 200_000, maksLama: 1, maksBerjalan: Infinity, topup: false, sederhana: true, ttdPemohon: false, mingguan: true },
    sukarela: { kode: "SR", nama: "Sukarela", maksJumlah: 3_000_000, maksLama: 5, maksBerjalan: 1, topup: false, sederhana: true, ttdPemohon: true, mingguan: false },
};

export const MAKS_LAMA_ANGSURAN = 12;

// kasbon: hari pengajuan (isoWeekday 1 = Senin). Anggota/lainnya s/d Kamis, Admin s/d Jumat.
const hariKasbonTerakhir = (role: unknown) => (role === "Admin" ? 5 : 4);
const TANGGAL_POTONG = 21;

export const bungaPinjaman = (jenis: string, lamaAngsuran: number) => {
    if (jenis === "kasbon" || jenis === "sukarela") return 0;
    return 2.25; // kredit_barang
}

// angsuran pokok dibulatkan ke rupiah; selisih pembulatan masuk ke angsuran terakhir
// bungaTersimpan: diubah saat acc tetap memakai persen bagi hasil saat diajukan
export const hitungPinjaman = (jenis: string, jumlah: number, lamaAngsuran: number, bungaTersimpan?: number) => {
    const bungaPersen = bungaTersimpan ?? bungaPinjaman(jenis, lamaAngsuran);
    const angsuranPokok = Math.round(jumlah / lamaAngsuran);
    const bungaPerBulan = Math.round(jumlah * bungaPersen / 100);
    const totalBunga = bungaPerBulan * lamaAngsuran;
    return {
        bungaPersen,
        angsuranPokok,
        bungaPerBulan,
        angsuranPerBulan: angsuranPokok + bungaPerBulan,
        totalBunga,
        totalBayar: jumlah + totalBunga,
    };
}

// bulan angsuran pertama dari tanggal acc
export const bulanPertamaAngsuran = (tanggalAcc: unknown) => {
    // teks "YYYY-MM-DD HH:mm:ss" = waktu Jakarta; Date dari mysql2 = waktu sebenarnya
    const m = typeof tanggalAcc === "string"
        ? moment.tz(tanggalAcc, "YYYY-MM-DD HH:mm:ss", "Asia/Jakarta")
        : moment(tanggalAcc as Date).tz("Asia/Jakarta");
    const awal = m.clone().startOf("month");
    return m.date() < TANGGAL_POTONG ? awal : awal.add(1, "month");
}

// angsuran yang sudah terbayar & sisa pokok pada waktu tertentu (bawaan: sekarang)
export const progresPinjaman = (row: RowDataPacket, pada: moment.Moment = moment().tz("Asia/Jakarta")) => {
    const jumlah = Number(row.jumlah);
    const lama = Number(row.lama_angsuran);
    if (row.status === "lunas") return { terbayar: lama, sisaPokok: 0, lunas: true };
    if (row.status !== "disetujui" || !row.tanggal_proses) return { terbayar: 0, sisaPokok: jumlah, lunas: false };

    const awal = bulanPertamaAngsuran(row.tanggal_proses);
    let terbayar = 0;
    for (let k = 0; k < lama; k++) {
        const jatuh = awal.clone().add(k, "month").date(TANGGAL_POTONG).startOf("day");
        if (!pada.isBefore(jatuh)) terbayar++;
    }
    const sisaPokok = terbayar >= lama ? 0 : jumlah - Math.round(jumlah / lama) * terbayar;
    return { terbayar, sisaPokok, lunas: terbayar >= lama };
}

// tabel pinjaman dibuat otomatis kalau belum ada
let tabelPinjamanSiap: Promise<void> | null = null;
const siapkanTabelPinjaman = () => {
    tabelPinjamanSiap ??= (async () => {
        await connKopsas.query(
            `CREATE TABLE IF NOT EXISTS pinjaman (
                id_pinjaman INT NOT NULL AUTO_INCREMENT PRIMARY KEY,
                no_pinjaman VARCHAR(30) NOT NULL,
                jenis VARCHAR(20) NOT NULL,
                tanggal DATETIME NOT NULL,
                kd_pelanggan VARCHAR(50) NOT NULL,
                nama VARCHAR(255) NULL,
                status_karyawan VARCHAR(100) NULL,
                divisi VARCHAR(100) NULL,
                tahun_masuk VARCHAR(10) NULL,
                jumlah DOUBLE NOT NULL DEFAULT 0,
                lama_angsuran INT NOT NULL DEFAULT 1,
                bunga_persen DOUBLE NOT NULL DEFAULT 0,
                angsuran_pokok DOUBLE NOT NULL DEFAULT 0,
                bunga_per_bulan DOUBLE NOT NULL DEFAULT 0,
                angsuran_per_bulan DOUBLE NOT NULL DEFAULT 0,
                total_bunga DOUBLE NOT NULL DEFAULT 0,
                total_bayar DOUBLE NOT NULL DEFAULT 0,
                keterangan TEXT NULL,
                status VARCHAR(20) NOT NULL DEFAULT 'menunggu',
                user_buat VARCHAR(255) NULL,
                user_proses VARCHAR(255) NULL,
                tanggal_proses DATETIME NULL,
                catatan_proses VARCHAR(255) NULL,
                tanggal_ubah DATETIME NULL,
                ttd_pengaju MEDIUMTEXT NULL,
                ttd_penyetuju MEDIUMTEXT NULL,
                id_topup INT NULL,
                sisa_pokok_topup DOUBLE NOT NULL DEFAULT 0,
                diterima DOUBLE NULL,
                lunas_oleh VARCHAR(30) NULL,
                tanggal_lunas DATETIME NULL,
                UNIQUE INDEX idx_pinjaman_nomor (no_pinjaman),
                INDEX idx_pinjaman_jenis (jenis, status),
                INDEX idx_pinjaman_pelanggan (kd_pelanggan)
            ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4`
        );
        // tabel yang dibuat versi sebelumnya
        await tambahKolomJikaBelumAda("pinjaman", "tanggal_ubah", "DATETIME NULL");
        await tambahKolomJikaBelumAda("pinjaman", "ttd_pengaju", "MEDIUMTEXT NULL");
        await tambahKolomJikaBelumAda("pinjaman", "ttd_penyetuju", "MEDIUMTEXT NULL");
        await tambahKolomJikaBelumAda("pinjaman", "id_topup", "INT NULL");
        await tambahKolomJikaBelumAda("pinjaman", "sisa_pokok_topup", "DOUBLE NOT NULL DEFAULT 0");
        await tambahKolomJikaBelumAda("pinjaman", "diterima", "DOUBLE NULL");
        await tambahKolomJikaBelumAda("pinjaman", "lunas_oleh", "VARCHAR(30) NULL");
        await tambahKolomJikaBelumAda("pinjaman", "tanggal_lunas", "DATETIME NULL");
    })().catch((error) => {
        tabelPinjamanSiap = null;
        throw error;
    });
    return tabelPinjamanSiap;
}

const sekarangJakarta = () => moment().tz("Asia/Jakarta").format("YYYY-MM-DD HH:mm:ss");

const teks = (v: unknown, maks = 255) => String(v ?? "").trim().slice(0, maks);

// tanggal acc dari Admin ("YYYY-MM-DD", kosong = hari ini) → DATETIME dengan jam sekarang
const tanggalAccDari = (v: unknown): string | null => {
    if (v === undefined || v === null || v === "") return sekarangJakarta();
    const t = moment.tz(String(v), "YYYY-MM-DD", true, "Asia/Jakarta");
    if (!t.isValid()) return null;
    return `${t.format("YYYY-MM-DD")} ${moment().tz("Asia/Jakarta").format("HH:mm:ss")}`;
}

// tanda tangan: data URL PNG dari canvas di browser
const MAKS_TTD = 150000;
const ttdValid = (v: unknown) => typeof v === "string" && v.startsWith("data:image/png;base64,") && v.length <= MAKS_TTD;

// status karyawan, divisi, tahun masuk dari payroll. Gagal/kosong = "" (pemohon mengisi sendiri)
export const ambilDataKaryawan = async (kode: string) => {
    try {
        const [rows] = await connPayroll.query<RowDataPacket[]>(
            `SELECT TRIM(ST_KERJA) AS status_karyawan, TRIM(BAGIAN) AS divisi, YEAR(TG_MASUK) AS tahun_masuk
            FROM payroll_new.dt_karyawan WHERE ID_KAR = ?`,
            [kode]
        );
        const r = rows[0];
        return {
            statusKaryawan: String(r?.status_karyawan ?? "").trim(),
            divisi: String(r?.divisi ?? "").trim(),
            tahunMasuk: r?.tahun_masuk ? String(r.tahun_masuk) : "",
        };
    } catch (error) {
        console.error("Ambil Data Karyawan Error:", error);
        return { statusKaryawan: "", divisi: "", tahunMasuk: "" };
    }
}

export const getDataKaryawanController = async (req: Request, res: Response) => {
    const { kode } = req.body ?? {};
    if (!kode) return res.status(400).json({ message: "Kode karyawan wajib diisi." });
    res.status(200).json(await ambilDataKaryawan(String(kode)));
}

const ubahKeKlien = (row: RowDataPacket) => ({
    idPinjaman: row.id_pinjaman,
    noPinjaman: row.no_pinjaman,
    jenis: row.jenis,
    tanggal: row.tanggal,
    kdPelanggan: row.kd_pelanggan,
    nama: row.nama,
    statusKaryawan: row.status_karyawan ?? "",
    divisi: row.divisi ?? "",
    tahunMasuk: row.tahun_masuk ?? "",
    jumlah: Number(row.jumlah),
    lamaAngsuran: Number(row.lama_angsuran),
    bungaPersen: Number(row.bunga_persen),
    angsuranPokok: Number(row.angsuran_pokok),
    bungaPerBulan: Number(row.bunga_per_bulan),
    angsuranPerBulan: Number(row.angsuran_per_bulan),
    totalBunga: Number(row.total_bunga),
    totalBayar: Number(row.total_bayar),
    keterangan: row.keterangan ?? "",
    status: row.status,
    userBuat: row.user_buat,
    userProses: row.user_proses,
    tanggalProses: row.tanggal_proses,
    catatanProses: row.catatan_proses,
    tanggalUbah: row.tanggal_ubah ?? null,
    ttdPengaju: row.ttd_pengaju ?? null,
    ttdPenyetuju: row.ttd_penyetuju ?? null,
    idTopup: row.id_topup ?? null,
    noTopup: row.no_topup ?? null,
    sisaPokokTopup: Number(row.sisa_pokok_topup ?? 0),
    diterima: row.diterima === null || row.diterima === undefined ? Number(row.jumlah) : Number(row.diterima),
    lunasOleh: row.lunas_oleh ?? null,
    tanggalLunas: row.tanggal_lunas ?? null,
});

// body { jenis?, kdPelanggan?, idPinjaman? } — tanpa kdPelanggan = semua pengajuan (petugas)
export const getPinjamanController = async (req: Request, res: Response) => {
    const { jenis, kdPelanggan, idPinjaman } = req.body ?? {};

    try {
        await siapkanTabelPinjaman();

        // hanya jenis yang masih ada (data Simpan Pinjam lama disembunyikan)
        const kondisi: string[] = [`p.jenis IN (?)`];
        const params: unknown[] = [Object.keys(JENIS_PINJAMAN)];
        if (jenis) {
            kondisi.push(`p.jenis = ?`);
            params.push(jenis);
        }
        if (kdPelanggan) {
            kondisi.push(`p.kd_pelanggan = ?`);
            params.push(kdPelanggan);
        }
        if (idPinjaman) {
            kondisi.push(`p.id_pinjaman = ?`);
            params.push(idPinjaman);
        }

        // daftar tanpa isi tanda tangan (berat); ambil 1 pengajuan (idPinjaman) menyertakannya
        const kolom = idPinjaman
            ? "p.*"
            : "p.*, NULL AS ttd_pengaju, NULL AS ttd_penyetuju";
        const [rows] = await connKopsas.query<RowDataPacket[]>(
            `SELECT ${kolom}, t.no_pinjaman AS no_topup
            FROM pinjaman p
            LEFT JOIN pinjaman t ON t.id_pinjaman = p.id_topup
            ${kondisi.length > 0 ? `WHERE ${kondisi.join(' AND ')}` : ''}
            ORDER BY p.tanggal DESC, p.id_pinjaman DESC
            LIMIT 5000`,
            params
        );

        res.status(200).json(rows.map(ubahKeKlien));
    } catch (error) {
        console.error("Get Pinjaman Error:", error);
        res.status(500).json({ message: 'Terjadi kesalahan pada server' });
    }
}

const ambilLock = async (connection: PoolConnection) => {
    const [rowLock] = await connection.query<RowDataPacket[]>(
        `SELECT GET_LOCK('kopsa_pinjaman', 10) AS dapat`
    );
    return Number(rowLock[0]?.dapat) === 1;
}

// aturan maksimal pinjaman berjalan & top up. kecualiId = pengajuan yang sedang diedit.
const cekAturanPinjaman = async (
    connection: PoolConnection,
    p: { kdPelanggan: string; jenis: string; jumlah: number; idTopup: number | null; kecualiId?: number; role?: unknown }
): Promise<{ error: string } | { sisaPokokTopup: number }> => {
    const aturan = JENIS_PINJAMAN[p.jenis];

    // kasbon mingguan: hari pengajuan & sekali per minggu (pengajuan baru saja; edit tetap di minggu yang sama)
    if (aturan.mingguan && !p.kecualiId) {
        const sekarang = moment().tz("Asia/Jakarta");
        if (sekarang.isoWeekday() > hariKasbonTerakhir(p.role)) {
            return { error: `Kasbon mingguan hanya bisa diajukan Senin - ${p.role === "Admin" ? "Jumat" : "Kamis"}.` };
        }
        const [rowsMinggu] = await connection.query<RowDataPacket[]>(
            `SELECT no_pinjaman FROM pinjaman
            WHERE kd_pelanggan = ? AND jenis = ? AND status NOT IN ('ditolak', 'batal') AND tanggal >= ? AND tanggal < ?
            LIMIT 1`,
            [
                p.kdPelanggan, p.jenis,
                sekarang.clone().startOf("isoWeek").format("YYYY-MM-DD HH:mm:ss"),
                sekarang.clone().startOf("isoWeek").add(1, "week").format("YYYY-MM-DD HH:mm:ss"),
            ]
        );
        if (rowsMinggu.length > 0) {
            return { error: `Kasbon minggu ini sudah diajukan (No. ${rowsMinggu[0].no_pinjaman}). Kasbon hanya bisa sekali seminggu.` };
        }
    }

    const [rows] = await connection.query<RowDataPacket[]>(
        `SELECT id_pinjaman, no_pinjaman, status, jumlah, lama_angsuran, tanggal_proses, id_topup
        FROM pinjaman
        WHERE kd_pelanggan = ? AND jenis = ? AND status IN ('menunggu', 'disetujui') AND id_pinjaman <> ?`,
        [p.kdPelanggan, p.jenis, p.kecualiId ?? 0]
    );
    const berjalan = rows.filter((r) => r.status === "menunggu" || !progresPinjaman(r).lunas);
    const nama = JENIS_PINJAMAN[p.jenis]?.nama ?? "pinjaman";

    if (!p.idTopup || !aturan.topup) {
        if (berjalan.length >= aturan.maksBerjalan) {
            return {
                error: aturan.topup
                    ? `Sudah ada ${berjalan.length} ${nama} berjalan (maksimal ${aturan.maksBerjalan}). Pilih top up pinjaman lama yang angsurannya sudah minimal 50%.`
                    : `Masih ada ${nama} yang berjalan (${berjalan[0].no_pinjaman}). Pengajuan baru bisa setelah lunas.`,
            };
        }
        return { sisaPokokTopup: 0 };
    }

    const lama = rows.find((r) => Number(r.id_pinjaman) === Number(p.idTopup));
    if (!lama || lama.status !== "disetujui") return { error: "Pinjaman yang di-top up tidak ditemukan atau belum disetujui." };
    const progres = progresPinjaman(lama);
    if (progres.lunas) return { error: `Pinjaman ${lama.no_pinjaman} sudah lunas, tidak perlu di-top up.` };
    if (progres.terbayar * 2 < Number(lama.lama_angsuran)) {
        return { error: `Pinjaman ${lama.no_pinjaman} baru terbayar ${progres.terbayar} dari ${lama.lama_angsuran} bulan. Top up minimal 50%.` };
    }
    if (rows.some((r) => r.status === "menunggu" && Number(r.id_topup) === Number(p.idTopup))) {
        return { error: `Pinjaman ${lama.no_pinjaman} sudah dipakai di pengajuan top up lain yang masih menunggu.` };
    }
    if (p.jumlah <= progres.sisaPokok) {
        return { error: `Jumlah pinjaman baru harus lebih besar dari sisa pokok pinjaman lama (Rp ${progres.sisaPokok.toLocaleString("id-ID")}).` };
    }
    return { sisaPokokTopup: progres.sisaPokok };
}

// jumlah & lama angsuran sesuai aturan jenis (pengajuan, edit, dan perubahan saat acc)
// maksJumlah: pengganti batas jenis (edit kasbon oleh petugas = tanpa batas)
const cekJumlahLama = (jenis: string, isiJumlah: unknown, isiLama: unknown, maksJumlah = JENIS_PINJAMAN[jenis].maksJumlah): { error: string } | { jumlah: number; lamaAngsuran: number } => {
    const aturan = JENIS_PINJAMAN[jenis];
    const jumlah = Math.round(Number(isiJumlah));
    // kasbon selalu 1x angsuran
    const lamaAngsuran = aturan.maksLama === 1 ? 1 : Number(isiLama);
    if (!Number.isFinite(jumlah) || jumlah <= 0) return { error: 'Jumlah pinjaman tidak valid.' };
    if (jumlah > maksJumlah) {
        return { error: `Maksimal ${aturan.nama} Rp ${maksJumlah.toLocaleString("id-ID")}.` };
    }
    if (!Number.isInteger(lamaAngsuran) || lamaAngsuran < 1 || lamaAngsuran > aturan.maksLama) {
        return { error: `Lama angsuran 1 - ${aturan.maksLama} bulan.` };
    }
    return { jumlah, lamaAngsuran };
}

// data pemohon & angka pinjaman yang sama dipakai input dan edit
const siapkanPengajuan = async (body: Record<string, unknown>, jenis: string, maksJumlah?: number) => {
    const aturan = JENIS_PINJAMAN[jenis];
    const angka = cekJumlahLama(jenis, body.jumlah, body.lamaAngsuran, maksJumlah);
    if ('error' in angka) return angka;
    const { jumlah, lamaAngsuran } = angka;
    const adaTtd = ttdValid(body.ttdPengaju);
    if (!adaTtd && aturan.ttdPemohon) return { error: 'Tanda tangan pemohon wajib diisi.' };

    // data karyawan dari payroll; yang kosong di payroll memakai isian pemohon
    const karyawan = await ambilDataKaryawan(String(body.kdPelanggan));
    const statusKaryawan = karyawan.statusKaryawan || teks(body.statusKaryawan, 100);
    const divisi = karyawan.divisi || teks(body.divisi, 100);
    const tahunMasuk = karyawan.tahunMasuk || teks(body.tahunMasuk, 10);
    if (!aturan.sederhana && (!statusKaryawan || !divisi || !tahunMasuk)) {
        return { error: 'Status karyawan, divisi, dan tahun masuk kerja wajib diisi.' };
    }
    const idTopup = aturan.topup ? Number(body.idTopup) || null : null;
    return { jumlah, lamaAngsuran, statusKaryawan, divisi, tahunMasuk, idTopup, ttdPengaju: adaTtd ? String(body.ttdPengaju) : null };
}

// kasbon bisa diinput petugas (izin kasbon.kelola, dicek authMiddleware) atas nama anggota: kdPelanggan = anggota itu
export const inputPinjamanController = async (req: CustomRequest, res: Response) => {
    const body = req.body ?? {};
    const { jenis, kdPelanggan, keterangan, userBuat, role } = body;
    const atasNama = !!req.user && String(kdPelanggan) !== req.user.id;

    const infoJenis = JENIS_PINJAMAN[jenis];
    if (!infoJenis) return res.status(400).json({ message: 'Jenis pinjaman tidak valid.' });
    if (!kdPelanggan || (!atasNama && !teks(body.nama))) return res.status(400).json({ message: 'Data pemohon tidak lengkap.' });
    const pesanTutup = await cekPinjamanBuka(jenis, infoJenis.nama);
    if (pesanTutup) return res.status(400).json({ message: pesanTutup });

    let connection: PoolConnection | null = null;
    let dapatLock = false;
    try {
        const data = await siapkanPengajuan(body, jenis);
        if ('error' in data) return res.status(400).json({ message: data.error });
        const { jumlah, lamaAngsuran } = data;
        if (infoJenis.mingguan) {
            const lewatBatas = await cekBatasKasbon(role, jumlah);
            if (lewatBatas) return res.status(400).json({ message: lewatBatas });
        }
        // atas nama anggota: nama dari data karyawan, bukan dari klien
        if (atasNama) {
            const [rowsKaryawan] = await connPayroll.query<RowDataPacket[]>(
                `SELECT NM_LKP AS nama FROM payroll_new.dt_karyawan WHERE ID_KAR = ? AND OFF <> '1'`,
                [kdPelanggan]
            );
            if (!teks(rowsKaryawan[0]?.nama)) return res.status(400).json({ message: 'Anggota tidak ditemukan di data karyawan.' });
            body.nama = teks(rowsKaryawan[0].nama);
        }
        const nama = body.nama;

        await siapkanTabelPinjaman();
        connection = await connKopsas.getConnection();
        dapatLock = await ambilLock(connection);
        if (!dapatLock) return res.status(503).json({ message: 'Server sedang sibuk, silakan coba lagi.' });

        // anti dobel: pengajuan yang sama (pemohon, jenis, jumlah, lama) masih menunggu dalam 1 menit terakhir
        const [rowsSama] = await connection.query<RowDataPacket[]>(
            `SELECT no_pinjaman FROM pinjaman
            WHERE kd_pelanggan = ? AND jenis = ? AND jumlah = ? AND lama_angsuran = ? AND status = 'menunggu'
            AND tanggal >= ?
            ORDER BY id_pinjaman DESC LIMIT 1`,
            [kdPelanggan, jenis, jumlah, lamaAngsuran, moment().tz("Asia/Jakarta").subtract(1, 'minute').format("YYYY-MM-DD HH:mm:ss")]
        );
        if (rowsSama.length > 0) {
            return res.status(200).json({ message: `Pengajuan sudah tersimpan (No. ${rowsSama[0].no_pinjaman}).`, noPinjaman: rowsSama[0].no_pinjaman });
        }

        const aturan = await cekAturanPinjaman(connection, { kdPelanggan: String(kdPelanggan), jenis, jumlah, idTopup: data.idTopup, role });
        if ('error' in aturan) return res.status(400).json({ message: aturan.error });

        const hitung = hitungPinjaman(jenis, jumlah, lamaAngsuran);
        const tanggal = sekarangJakarta();
        const noPinjaman = await generateNomorDokumen(connection, 'pinjaman', 'no_pinjaman', infoJenis.kode, tanggal);

        await connection.query<ResultSetHeader>(
            `INSERT INTO pinjaman (no_pinjaman, jenis, tanggal, kd_pelanggan, nama, status_karyawan, divisi, tahun_masuk,
                jumlah, lama_angsuran, bunga_persen, angsuran_pokok, bunga_per_bulan, angsuran_per_bulan, total_bunga, total_bayar,
                keterangan, status, user_buat, ttd_pengaju, id_topup, sisa_pokok_topup, diterima)
            VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'menunggu', ?, ?, ?, ?, ?)`,
            [
                noPinjaman, jenis, tanggal, kdPelanggan, teks(nama), data.statusKaryawan, data.divisi, data.tahunMasuk,
                jumlah, lamaAngsuran, hitung.bungaPersen, hitung.angsuranPokok, hitung.bungaPerBulan, hitung.angsuranPerBulan,
                hitung.totalBunga, hitung.totalBayar, teks(keterangan, 1000) || null, teks(userBuat) || null, data.ttdPengaju,
                data.idTopup, aturan.sisaPokokTopup, jumlah - aturan.sisaPokokTopup,
            ]
        );

        res.status(200).json({ message: `Pengajuan ${infoJenis.nama}${atasNama ? ` atas nama ${nama}` : ''} berhasil dikirim (No. ${noPinjaman}).`, noPinjaman });
    } catch (error) {
        console.error("Input Pinjaman Error:", error);
        res.status(500).json({ message: 'Terjadi kesalahan pada server' });
    } finally {
        if (dapatLock) await connection?.query(`SELECT RELEASE_LOCK('kopsa_pinjaman')`).catch(() => {});
        connection?.release();
    }
}

// edit pengajuan oleh pemohon sendiri selama masih menunggu (kasbon: juga petugas dengan izin
// kasbon.kelola, termasuk yang sudah disetujui; status & tanggal acc tetap). body { idPinjaman, kdPelanggan, jumlah, lamaAngsuran,
// keterangan, idTopup?, statusKaryawan?, divisi?, tahunMasuk?, ttdPengaju }. Bagi hasil dihitung ulang.
export const updatePinjamanController = async (req: Request, res: Response) => {
    const body = req.body ?? {};
    const { idPinjaman, kdPelanggan, keterangan, role } = body;
    if (!idPinjaman || !kdPelanggan) return res.status(400).json({ message: 'Permintaan tidak valid.' });

    let connection: PoolConnection | null = null;
    let dapatLock = false;
    try {
        await siapkanTabelPinjaman();
        connection = await connKopsas.getConnection();
        dapatLock = await ambilLock(connection);
        if (!dapatLock) return res.status(503).json({ message: 'Server sedang sibuk, silakan coba lagi.' });

        const [rows] = await connection.query<RowDataPacket[]>(
            `SELECT no_pinjaman, jenis, status, kd_pelanggan, nama, jumlah FROM pinjaman WHERE id_pinjaman = ?`,
            [idPinjaman]
        );
        const lama = rows[0];
        if (!lama || !JENIS_PINJAMAN[lama.jenis]) return res.status(404).json({ message: 'Pengajuan tidak ditemukan.' });
        const pemilik = String(lama.kd_pelanggan);
        const milikOrangLain = pemilik !== String(kdPelanggan);
        const kelolaKasbon = JENIS_PINJAMAN[lama.jenis].mingguan && !(await cekIzin(role, 'kasbon.kelola'));
        if (milikOrangLain && !kelolaKasbon) {
            return res.status(403).json({ message: 'Anda hanya bisa mengubah pengajuan sendiri.' });
        }
        if (lama.status !== 'menunggu' && !(kelolaKasbon && lama.status === 'disetujui')) {
            return res.status(400).json({ message: `Pengajuan ${lama.no_pinjaman} sudah diproses, tidak bisa diubah.` });
        }

        // kasbon: petugas bebas mengubah nominal; pemilik boleh mempertahankan nominal yang sudah diubah petugas
        const maksJumlah = kelolaKasbon ? Infinity
            : JENIS_PINJAMAN[lama.jenis].mingguan ? Math.max(JENIS_PINJAMAN[lama.jenis].maksJumlah, Number(lama.jumlah)) : undefined;
        const data = await siapkanPengajuan({ ...body, kdPelanggan: pemilik }, lama.jenis, maksJumlah);
        if ('error' in data) return res.status(400).json({ message: data.error });
        if (JENIS_PINJAMAN[lama.jenis].mingguan) {
            const lewatBatas = await cekBatasKasbon(role, data.jumlah, Number(lama.jumlah));
            if (lewatBatas) return res.status(400).json({ message: lewatBatas });
        }
        const aturan = await cekAturanPinjaman(connection, {
            kdPelanggan: pemilik, jenis: lama.jenis, jumlah: data.jumlah, idTopup: data.idTopup, kecualiId: Number(idPinjaman),
        });
        if ('error' in aturan) return res.status(400).json({ message: aturan.error });
        const hitung = hitungPinjaman(lama.jenis, data.jumlah, data.lamaAngsuran);

        const [hasil] = await connection.query<ResultSetHeader>(
            `UPDATE pinjaman SET status_karyawan = ?, divisi = ?, tahun_masuk = ?, jumlah = ?, lama_angsuran = ?,
                bunga_persen = ?, angsuran_pokok = ?, bunga_per_bulan = ?, angsuran_per_bulan = ?, total_bunga = ?, total_bayar = ?,
                keterangan = ?, ttd_pengaju = ?, tanggal_ubah = ?, id_topup = ?, sisa_pokok_topup = ?, diterima = ?
            WHERE id_pinjaman = ? AND status = ?`,
            [
                data.statusKaryawan, data.divisi, data.tahunMasuk, data.jumlah, data.lamaAngsuran,
                hitung.bungaPersen, hitung.angsuranPokok, hitung.bungaPerBulan, hitung.angsuranPerBulan, hitung.totalBunga, hitung.totalBayar,
                teks(keterangan, 1000) || null, data.ttdPengaju, sekarangJakarta(),
                data.idTopup, aturan.sisaPokokTopup, data.jumlah - aturan.sisaPokokTopup, idPinjaman, lama.status,
            ]
        );
        if (hasil.affectedRows === 0) {
            return res.status(400).json({ message: `Pengajuan ${lama.no_pinjaman} sudah diproses, tidak bisa diubah.` });
        }

        res.status(200).json({ message: `Pengajuan ${lama.no_pinjaman}${milikOrangLain ? ` atas nama ${lama.nama}` : ''} berhasil diubah${Number(lama.jumlah) !== data.jumlah ? ` (Rp ${Number(lama.jumlah).toLocaleString("id-ID")} menjadi Rp ${data.jumlah.toLocaleString("id-ID")})` : ''}.` });
    } catch (error) {
        console.error("Update Pinjaman Error:", error);
        res.status(500).json({ message: 'Terjadi kesalahan pada server' });
    } finally {
        if (dapatLock) await connection?.query(`SELECT RELEASE_LOCK('kopsa_pinjaman')`).catch(() => {});
        connection?.release();
    }
}

// body { idPinjaman, aksi: setujui | tolak | batal, catatan?, userProses, role, kdPelanggan?, ttdPenyetuju?, tanggalAcc?, jumlah?, lamaAngsuran? }
// setujui/tolak butuh izin "pinjaman.proses" (setujui wajib tanda tangan penyetuju; tanggalAcc "YYYY-MM-DD", kosong = hari ini).
// jumlah & lamaAngsuran (hanya setujui, kosong = sesuai pengajuan): diubah penyetuju, angka pengajuan awal ditulis di catatan.
// batal: kdPelanggan dikirim = pemohon membatalkan miliknya sendiri.
// Setujui pengajuan top up: sisa pokok pinjaman lama dihitung pada tanggal acc, pinjaman lama jadi "lunas".
export const statusPinjamanController = async (req: Request, res: Response) => {
    const { idPinjaman, aksi, catatan, userProses, role, kdPelanggan, ttdPenyetuju, tanggalAcc, jumlah, lamaAngsuran } = req.body ?? {};
    const statusBaru: Record<string, string> = { setujui: 'disetujui', tolak: 'ditolak', batal: 'batal' };

    if (!idPinjaman || !statusBaru[aksi]) return res.status(400).json({ message: 'Permintaan tidak valid.' });
    const tanggalProses = aksi === 'setujui' ? tanggalAccDari(tanggalAcc) : sekarangJakarta();
    if (!tanggalProses) return res.status(400).json({ message: 'Tanggal acc tidak valid.' });

    let connection: PoolConnection | null = null;
    let dapatLock = false;
    try {
        await siapkanTabelPinjaman();

        if (aksi !== 'batal' || !kdPelanggan) {
            const ditolak = await cekIzin(role, 'pinjaman.proses');
            if (ditolak) return res.status(403).json({ message: ditolak });
        }

        connection = await connKopsas.getConnection();
        dapatLock = await ambilLock(connection);
        if (!dapatLock) return res.status(503).json({ message: 'Server sedang sibuk, silakan coba lagi.' });

        const [rows] = await connection.query<RowDataPacket[]>(
            `SELECT no_pinjaman, jenis, status, kd_pelanggan, jumlah, lama_angsuran, bunga_persen, id_topup FROM pinjaman WHERE id_pinjaman = ?`,
            [idPinjaman]
        );
        const data = rows[0];
        if (!data || !JENIS_PINJAMAN[data.jenis]) return res.status(404).json({ message: 'Pengajuan tidak ditemukan.' });
        if (aksi === 'batal' && kdPelanggan && String(data.kd_pelanggan) !== String(kdPelanggan)) {
            return res.status(403).json({ message: 'Anda hanya bisa membatalkan pengajuan sendiri.' });
        }
        if (data.status !== 'menunggu') {
            return res.status(400).json({ message: `Pengajuan ${data.no_pinjaman} sudah tidak menunggu persetujuan.` });
        }
        // kasbon & sukarela: tanda tangan penyetuju tidak wajib
        const adaTtdPenyetuju = ttdValid(ttdPenyetuju);
        if (aksi === 'setujui' && !adaTtdPenyetuju && !JENIS_PINJAMAN[data.jenis]?.sederhana) {
            return res.status(400).json({ message: 'Tanda tangan penyetuju wajib diisi.' });
        }

        // jumlah & lama angsuran yang disetujui
        const jumlahAwal = Number(data.jumlah);
        const lamaAwal = Number(data.lama_angsuran);
        let acc = { jumlah: jumlahAwal, lamaAngsuran: lamaAwal };
        if (aksi === 'setujui' && (jumlah !== undefined || lamaAngsuran !== undefined)) {
            const angka = cekJumlahLama(data.jenis, jumlah ?? jumlahAwal, lamaAngsuran ?? lamaAwal);
            if ('error' in angka) return res.status(400).json({ message: angka.error });
            acc = angka;
        }
        const diubah = acc.jumlah !== jumlahAwal || acc.lamaAngsuran !== lamaAwal;
        const hitung = hitungPinjaman(data.jenis, acc.jumlah, acc.lamaAngsuran, Number(data.bunga_persen));
        const catatanUbah = diubah ? `Pengajuan awal Rp ${jumlahAwal.toLocaleString("id-ID")}, ${lamaAwal} bulan` : '';

        // top up: sisa pokok pinjaman lama pada tanggal acc
        let sisaPokokTopup: number | null = null;
        let noLama: string | null = null;
        if (aksi === 'setujui' && data.id_topup) {
            const [rowsLama] = await connection.query<RowDataPacket[]>(
                `SELECT * FROM pinjaman WHERE id_pinjaman = ?`,
                [data.id_topup]
            );
            const lama = rowsLama[0];
            if (!lama || lama.status !== 'disetujui') {
                return res.status(400).json({ message: 'Pinjaman lama yang di-top up sudah tidak berjalan. Minta pemohon mengedit pengajuan.' });
            }
            const progres = progresPinjaman(lama, moment.tz(tanggalProses, "YYYY-MM-DD HH:mm:ss", "Asia/Jakarta"));
            if (progres.sisaPokok >= acc.jumlah) {
                return res.status(400).json({ message: `Sisa pokok pinjaman lama (Rp ${progres.sisaPokok.toLocaleString("id-ID")}) tidak lebih kecil dari pinjaman baru.` });
            }
            sisaPokokTopup = progres.sisaPokok;
            noLama = lama.no_pinjaman;
        }

        await connection.beginTransaction();
        const [hasil] = await connection.query<ResultSetHeader>(
            `UPDATE pinjaman SET status = ?, user_proses = ?, tanggal_proses = ?, catatan_proses = ?, ttd_penyetuju = ?
                ${diubah ? ', jumlah = ?, lama_angsuran = ?, angsuran_pokok = ?, bunga_per_bulan = ?, angsuran_per_bulan = ?, total_bunga = ?, total_bayar = ?' : ''}
                ${sisaPokokTopup !== null ? ', sisa_pokok_topup = ?' : ''}
                ${diubah || sisaPokokTopup !== null ? ', diterima = ?' : ''}
            WHERE id_pinjaman = ? AND status = 'menunggu'`,
            [
                statusBaru[aksi], teks(userProses) || null, tanggalProses, teks([catatanUbah, teks(catatan)].filter(Boolean).join(' · ')) || null,
                aksi === 'setujui' && adaTtdPenyetuju ? ttdPenyetuju : null,
                ...(diubah ? [
                    acc.jumlah, acc.lamaAngsuran, hitung.angsuranPokok, hitung.bungaPerBulan, hitung.angsuranPerBulan, hitung.totalBunga, hitung.totalBayar,
                ] : []),
                ...(sisaPokokTopup !== null ? [sisaPokokTopup] : []),
                ...(diubah || sisaPokokTopup !== null ? [acc.jumlah - (sisaPokokTopup ?? 0)] : []),
                idPinjaman,
            ]
        );
        if (hasil.affectedRows === 0) {
            await connection.rollback();
            return res.status(400).json({ message: `Pengajuan ${data.no_pinjaman} sudah diproses.` });
        }
        if (sisaPokokTopup !== null) {
            await connection.query(
                `UPDATE pinjaman SET status = 'lunas', lunas_oleh = ?, tanggal_lunas = ? WHERE id_pinjaman = ?`,
                [data.no_pinjaman, tanggalProses, data.id_topup]
            );
        }
        await connection.commit();

        const pesan: Record<string, string> = { setujui: 'disetujui', tolak: 'ditolak', batal: 'dibatalkan' };
        res.status(200).json({
            message: `Pengajuan ${data.no_pinjaman} ${pesan[aksi]}${diubah ? ` sebesar Rp ${acc.jumlah.toLocaleString("id-ID")}, ${acc.lamaAngsuran} bulan (diajukan Rp ${jumlahAwal.toLocaleString("id-ID")}, ${lamaAwal} bulan)` : ''}.${noLama ? ` Pinjaman ${noLama} dilunasi dengan top up.` : ''}`,
        });
    } catch (error) {
        await connection?.rollback().catch(() => {});
        console.error("Status Pinjaman Error:", error);
        res.status(500).json({ message: 'Terjadi kesalahan pada server' });
    } finally {
        if (dapatLock) await connection?.query(`SELECT RELEASE_LOCK('kopsa_pinjaman')`).catch(() => {});
        connection?.release();
    }
}

// Admin mengubah tanggal acc pinjaman yang sudah disetujui. body { idPinjaman, tanggalAcc: "YYYY-MM-DD", role, userProses }
export const tanggalAccPinjamanController = async (req: Request, res: Response) => {
    const { idPinjaman, tanggalAcc, role } = req.body ?? {};
    if (!idPinjaman || !tanggalAcc) return res.status(400).json({ message: 'Permintaan tidak valid.' });
    const t = moment.tz(String(tanggalAcc), "YYYY-MM-DD", true, "Asia/Jakarta");
    if (!t.isValid()) return res.status(400).json({ message: 'Tanggal acc tidak valid.' });

    try {
        await siapkanTabelPinjaman();
        const ditolak = await cekIzin(role, 'pinjaman.proses');
        if (ditolak) return res.status(403).json({ message: ditolak });

        const [rows] = await connKopsas.query<RowDataPacket[]>(
            `SELECT no_pinjaman, jenis, status, tanggal_proses FROM pinjaman WHERE id_pinjaman = ?`,
            [idPinjaman]
        );
        const data = rows[0];
        if (!data || !JENIS_PINJAMAN[data.jenis]) return res.status(404).json({ message: 'Pengajuan tidak ditemukan.' });
        if (data.status !== 'disetujui') {
            return res.status(400).json({ message: `Tanggal acc hanya bisa diubah untuk pinjaman yang disetujui dan belum lunas top up.` });
        }

        // jam acc lama dipertahankan
        const jam = data.tanggal_proses ? moment(data.tanggal_proses).tz("Asia/Jakarta").format("HH:mm:ss") : "12:00:00";
        await connKopsas.query(
            `UPDATE pinjaman SET tanggal_proses = ? WHERE id_pinjaman = ? AND status = 'disetujui'`,
            [`${t.format("YYYY-MM-DD")} ${jam}`, idPinjaman]
        );
        const bulan = bulanPertamaAngsuran(`${t.format("YYYY-MM-DD")} ${jam}`).format("MM/YYYY");
        res.status(200).json({ message: `Tanggal acc ${data.no_pinjaman} diubah ke ${t.format("DD/MM/YYYY")} (angsuran pertama ${bulan}).` });
    } catch (error) {
        console.error("Tanggal Acc Pinjaman Error:", error);
        res.status(500).json({ message: 'Terjadi kesalahan pada server' });
    }
}
