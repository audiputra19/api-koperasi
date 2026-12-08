import { Request, Response } from "express";
import connKopsas from "../config/db/kopsas";
import { ResultSetHeader, RowDataPacket } from "mysql2";
import { PoolConnection } from "mysql2/promise";
import moment from "moment-timezone";
import { generateNomorDokumen } from "./kasirController";
import { cekIzin } from "./pengaturanController";

// Pinjaman (formulir pinjaman dana koperasi), 2 jenis dengan format formulir yang sama:
// - simpan_pinjam (No. 0001/SP/KOPSA/MM/YY): bunga flat per bulan 2,5% (1-4 bln), 2,75% (5-8 bln), 3% (9-12 bln)
// - kredit_barang (No. 0001/KB/KOPSA/MM/YY): bunga flat 2,5% per bulan
// Bunga flat = persen × jumlah pinjaman, sama setiap bulan. Pengajuan masuk status "menunggu", lalu disetujui/ditolak
// (izin "pinjaman.proses", Admin selalu boleh) atau dibatalkan pemohon selama masih menunggu.
// Rumus yang sama ada di frontend (koperasi-next-app src/features/pinjaman/simulasi.ts) — kalau mengubah bunga, ubah keduanya.

export const JENIS_PINJAMAN: Record<string, { kode: string; nama: string }> = {
    simpan_pinjam: { kode: "SP", nama: "Simpan Pinjam" },
    kredit_barang: { kode: "KB", nama: "Kredit Barang" },
};

export const MAKS_LAMA_ANGSURAN = 12;

export const bungaPinjaman = (jenis: string, lamaAngsuran: number) => {
    if (jenis === "kredit_barang") return 2.5;
    if (lamaAngsuran <= 4) return 2.5;
    if (lamaAngsuran <= 8) return 2.75;
    return 3;
}

// angsuran pokok dibulatkan ke rupiah; selisih pembulatan masuk ke angsuran terakhir
export const hitungPinjaman = (jenis: string, jumlah: number, lamaAngsuran: number) => {
    const bungaPersen = bungaPinjaman(jenis, lamaAngsuran);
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
                UNIQUE INDEX idx_pinjaman_nomor (no_pinjaman),
                INDEX idx_pinjaman_jenis (jenis, status),
                INDEX idx_pinjaman_pelanggan (kd_pelanggan)
            ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4`
        );
    })().catch((error) => {
        tabelPinjamanSiap = null;
        throw error;
    });
    return tabelPinjamanSiap;
}

const sekarangJakarta = () => moment().tz("Asia/Jakarta").format("YYYY-MM-DD HH:mm:ss");

const teks = (v: unknown, maks = 255) => String(v ?? "").trim().slice(0, maks);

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
});

// body { jenis?, kdPelanggan?, idPinjaman? } — tanpa kdPelanggan = semua pengajuan (petugas)
export const getPinjamanController = async (req: Request, res: Response) => {
    const { jenis, kdPelanggan, idPinjaman } = req.body ?? {};

    try {
        await siapkanTabelPinjaman();

        const kondisi: string[] = [];
        const params: unknown[] = [];
        if (jenis) {
            kondisi.push(`jenis = ?`);
            params.push(jenis);
        }
        if (kdPelanggan) {
            kondisi.push(`kd_pelanggan = ?`);
            params.push(kdPelanggan);
        }
        if (idPinjaman) {
            kondisi.push(`id_pinjaman = ?`);
            params.push(idPinjaman);
        }

        const [rows] = await connKopsas.query<RowDataPacket[]>(
            `SELECT * FROM pinjaman
            ${kondisi.length > 0 ? `WHERE ${kondisi.join(' AND ')}` : ''}
            ORDER BY tanggal DESC, id_pinjaman DESC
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

export const inputPinjamanController = async (req: Request, res: Response) => {
    const { jenis, kdPelanggan, nama, statusKaryawan, divisi, tahunMasuk, keterangan, userBuat } = req.body ?? {};
    const jumlah = Math.round(Number(req.body?.jumlah));
    const lamaAngsuran = Number(req.body?.lamaAngsuran);

    const infoJenis = JENIS_PINJAMAN[jenis];
    if (!infoJenis) return res.status(400).json({ message: 'Jenis pinjaman tidak valid.' });
    if (!kdPelanggan || !teks(nama)) return res.status(400).json({ message: 'Data pemohon tidak lengkap.' });
    if (!teks(statusKaryawan) || !teks(divisi) || !teks(tahunMasuk)) {
        return res.status(400).json({ message: 'Status karyawan, divisi, dan tahun masuk kerja wajib diisi.' });
    }
    if (!Number.isFinite(jumlah) || jumlah <= 0) return res.status(400).json({ message: 'Jumlah pinjaman tidak valid.' });
    if (!Number.isInteger(lamaAngsuran) || lamaAngsuran < 1 || lamaAngsuran > MAKS_LAMA_ANGSURAN) {
        return res.status(400).json({ message: `Lama angsuran 1 - ${MAKS_LAMA_ANGSURAN} bulan.` });
    }

    let connection: PoolConnection | null = null;
    let dapatLock = false;
    try {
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

        const hitung = hitungPinjaman(jenis, jumlah, lamaAngsuran);
        const tanggal = sekarangJakarta();
        const noPinjaman = await generateNomorDokumen(connection, 'pinjaman', 'no_pinjaman', infoJenis.kode, tanggal);

        await connection.query<ResultSetHeader>(
            `INSERT INTO pinjaman (no_pinjaman, jenis, tanggal, kd_pelanggan, nama, status_karyawan, divisi, tahun_masuk,
                jumlah, lama_angsuran, bunga_persen, angsuran_pokok, bunga_per_bulan, angsuran_per_bulan, total_bunga, total_bayar,
                keterangan, status, user_buat)
            VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'menunggu', ?)`,
            [
                noPinjaman, jenis, tanggal, kdPelanggan, teks(nama), teks(statusKaryawan, 100), teks(divisi, 100), teks(tahunMasuk, 10),
                jumlah, lamaAngsuran, hitung.bungaPersen, hitung.angsuranPokok, hitung.bungaPerBulan, hitung.angsuranPerBulan,
                hitung.totalBunga, hitung.totalBayar, teks(keterangan, 1000) || null, teks(userBuat) || null,
            ]
        );

        res.status(200).json({ message: `Pengajuan ${infoJenis.nama} berhasil dikirim (No. ${noPinjaman}).`, noPinjaman });
    } catch (error) {
        console.error("Input Pinjaman Error:", error);
        res.status(500).json({ message: 'Terjadi kesalahan pada server' });
    } finally {
        if (dapatLock) await connection?.query(`SELECT RELEASE_LOCK('kopsa_pinjaman')`).catch(() => {});
        connection?.release();
    }
}

// body { idPinjaman, aksi: setujui | tolak | batal, catatan?, userProses, role, kdPelanggan? }
// setujui/tolak butuh izin "pinjaman.proses". batal: kdPelanggan dikirim = pemohon membatalkan miliknya sendiri.
export const statusPinjamanController = async (req: Request, res: Response) => {
    const { idPinjaman, aksi, catatan, userProses, role, kdPelanggan } = req.body ?? {};
    const statusBaru: Record<string, string> = { setujui: 'disetujui', tolak: 'ditolak', batal: 'batal' };

    if (!idPinjaman || !statusBaru[aksi]) return res.status(400).json({ message: 'Permintaan tidak valid.' });

    try {
        await siapkanTabelPinjaman();

        if (aksi !== 'batal' || !kdPelanggan) {
            const ditolak = await cekIzin(role, 'pinjaman.proses');
            if (ditolak) return res.status(403).json({ message: ditolak });
        }

        const [rows] = await connKopsas.query<RowDataPacket[]>(
            `SELECT no_pinjaman, status, kd_pelanggan FROM pinjaman WHERE id_pinjaman = ?`,
            [idPinjaman]
        );
        const data = rows[0];
        if (!data) return res.status(404).json({ message: 'Pengajuan tidak ditemukan.' });
        if (aksi === 'batal' && kdPelanggan && String(data.kd_pelanggan) !== String(kdPelanggan)) {
            return res.status(403).json({ message: 'Anda hanya bisa membatalkan pengajuan sendiri.' });
        }
        if (data.status !== 'menunggu') {
            return res.status(400).json({ message: `Pengajuan ${data.no_pinjaman} sudah tidak menunggu persetujuan.` });
        }

        const [hasil] = await connKopsas.query<ResultSetHeader>(
            `UPDATE pinjaman SET status = ?, user_proses = ?, tanggal_proses = ?, catatan_proses = ?
            WHERE id_pinjaman = ? AND status = 'menunggu'`,
            [statusBaru[aksi], teks(userProses) || null, sekarangJakarta(), teks(catatan) || null, idPinjaman]
        );
        if (hasil.affectedRows === 0) {
            return res.status(400).json({ message: `Pengajuan ${data.no_pinjaman} sudah diproses.` });
        }

        const pesan: Record<string, string> = { setujui: 'disetujui', tolak: 'ditolak', batal: 'dibatalkan' };
        res.status(200).json({ message: `Pengajuan ${data.no_pinjaman} ${pesan[aksi]}.` });
    } catch (error) {
        console.error("Status Pinjaman Error:", error);
        res.status(500).json({ message: 'Terjadi kesalahan pada server' });
    }
}
