import { Request, Response } from "express";
import connPayroll from "../config/db/payroll";
import { ResultSetHeader, RowDataPacket } from "mysql2";
import { PoolConnection } from "mysql2/promise";
import { cekIzin } from "./pengaturanController";

// Potongan Forkis (infaq): nominal tetap per karyawan yang dipotong setiap bulan, di database payroll
// (payroll_new.forkis_pot: ID_KAR, potongan), dibaca langsung oleh perhitungan slip gaji. Menggantikan halaman
// Forkis di sistem lama (inventory-id/forkis.php) dengan tabel yang sama. Terpisah dari Bon Koperasi / Rekap Tagihan.
// Tambah/ubah/hapus = izin "forkis.kelola" (bawaan hanya Admin).

const MAKS_JUMLAH = 100_000_000;
const formatRupiah = (n: number) => `Rp ${n.toLocaleString("id-ID")}`;

const pesanError = (error: unknown) => {
    const kode = (error as { code?: string })?.code ?? "";
    return /ACCESS_DENIED|DBACCESS/.test(kode)
        ? "User database Kopsa belum diberi izin mengubah tabel forkis_pot di database payroll."
        : "Terjadi kesalahan pada server";
};

export const getForkisController = async (_req: Request, res: Response) => {
    try {
        const [rows] = await connPayroll.query<RowDataPacket[]>(
            `SELECT forkis_pot.ID_KAR AS kode, dt_karyawan.NM_LKP AS nama, dt_karyawan.OFF AS keluar, forkis_pot.potongan AS jumlah
            FROM payroll_new.forkis_pot
            LEFT JOIN payroll_new.dt_karyawan ON dt_karyawan.ID_KAR = forkis_pot.ID_KAR
            ORDER BY dt_karyawan.NM_LKP`
        );
        res.status(200).json(rows.map((r) => ({
            kode: String(r.kode),
            nama: r.nama ?? "",
            jumlah: Number(r.jumlah ?? 0),
            keluar: String(r.keluar ?? "1") !== "0", // sudah tidak bekerja / tidak ada di data karyawan
        })));
    } catch (error) {
        console.error("Get Forkis Error:", error);
        res.status(400).json({ message: "Terjadi kesalahan pada server" });
    }
}

// body { kode, jumlah, baru, role } — baru = tambah karyawan (ditolak kalau sudah terdaftar), selain itu ubah nominal
export const simpanForkisController = async (req: Request, res: Response) => {
    const { kode, jumlah, baru, role } = req.body ?? {};
    const nik = Number(kode);
    const nilai = typeof jumlah === "number" ? Math.round(jumlah) : NaN;
    if (!Number.isInteger(nik) || nik <= 0) return res.status(400).json({ message: "Pilih karyawan." });
    if (!Number.isFinite(nilai) || nilai <= 0 || nilai > MAKS_JUMLAH) return res.status(400).json({ message: "Jumlah potongan tidak valid." });

    let connection: PoolConnection | null = null;
    let dapatLock = false;
    try {
        const ditolak = await cekIzin(role, "forkis.kelola");
        if (ditolak) return res.status(403).json({ message: ditolak });

        // lock: klik ganda / dua admin tidak membuat karyawan terdaftar dua kali
        connection = await connPayroll.getConnection();
        const [rowLock] = await connection.query<RowDataPacket[]>(`SELECT GET_LOCK('kopsa_forkis', 10) AS dapat`);
        dapatLock = Number(rowLock[0]?.dapat) === 1;
        if (!dapatLock) return res.status(503).json({ message: "Server sedang sibuk, silakan coba lagi." });

        const [karyawan] = await connection.query<RowDataPacket[]>(`SELECT NM_LKP, OFF FROM payroll_new.dt_karyawan WHERE ID_KAR = ?`, [nik]);
        const nama = karyawan[0]?.NM_LKP || `NIK ${nik}`;
        const [ada] = await connection.query<RowDataPacket[]>(`SELECT potongan FROM payroll_new.forkis_pot WHERE ID_KAR = ? LIMIT 1`, [nik]);

        if (baru) {
            if (!karyawan[0] || String(karyawan[0].OFF) !== "0") return res.status(400).json({ message: "Karyawan tidak ditemukan atau sudah tidak bekerja." });
            if (ada[0]) {
                // kirim ulang data yang sama (mis. koneksi putus) tidak dianggap salah
                if (Number(ada[0].potongan) === nilai) return res.status(200).json({ message: `Potongan Forkis ${nama} ${formatRupiah(nilai)} sudah tersimpan.` });
                return res.status(400).json({ message: `${nama} sudah terdaftar (${formatRupiah(Number(ada[0].potongan))}). Pakai tombol ubah.` });
            }
            await connection.query(`INSERT INTO payroll_new.forkis_pot (ID_KAR, potongan) VALUES (?, ?)`, [nik, nilai]);
            return res.status(200).json({ message: `Potongan Forkis ${nama} ${formatRupiah(nilai)} per bulan tersimpan.` });
        }

        if (!ada[0]) return res.status(404).json({ message: `${nama} tidak ada di daftar Forkis.` });
        await connection.query(`UPDATE payroll_new.forkis_pot SET potongan = ? WHERE ID_KAR = ?`, [nilai, nik]);
        res.status(200).json({ message: `Potongan Forkis ${nama} diubah dari ${formatRupiah(Number(ada[0].potongan))} menjadi ${formatRupiah(nilai)}.` });
    } catch (error) {
        console.error("Simpan Forkis Error:", error);
        res.status(400).json({ message: pesanError(error) });
    } finally {
        if (connection) {
            if (dapatLock) await connection.query(`SELECT RELEASE_LOCK('kopsa_forkis')`).catch(() => {});
            connection.release();
        }
    }
}

// body { kode, role }
export const hapusForkisController = async (req: Request, res: Response) => {
    const { kode, role } = req.body ?? {};
    const nik = Number(kode);
    if (!Number.isInteger(nik) || nik <= 0) return res.status(400).json({ message: "NIK tidak valid." });

    try {
        const ditolak = await cekIzin(role, "forkis.kelola");
        if (ditolak) return res.status(403).json({ message: ditolak });

        const [karyawan] = await connPayroll.query<RowDataPacket[]>(`SELECT NM_LKP FROM payroll_new.dt_karyawan WHERE ID_KAR = ?`, [nik]);
        const nama = karyawan[0]?.NM_LKP || `NIK ${nik}`;
        const [hasil] = await connPayroll.query<ResultSetHeader>(`DELETE FROM payroll_new.forkis_pot WHERE ID_KAR = ?`, [nik]);
        if (!hasil.affectedRows) return res.status(404).json({ message: `${nama} tidak ada di daftar Forkis.` });
        res.status(200).json({ message: `Potongan Forkis ${nama} dihapus.` });
    } catch (error) {
        console.error("Hapus Forkis Error:", error);
        res.status(400).json({ message: pesanError(error) });
    }
}
