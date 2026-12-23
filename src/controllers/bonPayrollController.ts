import { Request, Response } from "express";
import connPayroll from "../config/db/payroll";
import { ResultSetHeader, RowDataPacket } from "mysql2";
import { PoolConnection } from "mysql2/promise";
import moment from "moment-timezone";
import { cekIzin } from "./pengaturanController";

// Bon Koperasi: potongan koperasi per karyawan per bulan di database payroll (payroll_new.koperasi_pot), dibaca
// langsung oleh perhitungan slip gaji. Menggantikan upload CSV di sistem lama (inventory-id/pot_kop.php).
// pot_kop = total potongan 1 bulan (kolom NET di Rekap Tagihan, sudah termasuk simpanan wajib), rupiah bulat.
// Kolom stts (iuran, sistem lama) tidak diubah; baris baru = 0 seperti data selama ini.
// Kirim/hapus = izin "bon.kirim" (bawaan hanya Admin).

const MAKS_JUMLAH = 1_000_000_000;
const MAKS_BARIS = 2000;
const FORMAT_BULAN = /^\d{4}-(0[1-9]|1[0-2])$/;
const NAMA_BULAN = ["Januari", "Februari", "Maret", "April", "Mei", "Juni", "Juli", "Agustus", "September", "Oktober", "November", "Desember"];
const namaBulan = (bulan: string) => `${NAMA_BULAN[Number(bulan.slice(5, 7)) - 1]} ${bulan.slice(0, 4)}`;
const pecahBulan = (bulan: string) => ({ tahun: Number(bulan.slice(0, 4)), bln: Number(bulan.slice(5, 7)) });

const pesanError = (error: unknown) => {
    const kode = (error as { code?: string })?.code ?? "";
    return /ACCESS_DENIED|DBACCESS/.test(kode)
        ? "User database Kopsa belum diberi izin mengubah tabel koperasi_pot di database payroll."
        : "Terjadi kesalahan pada server";
};

// endpoint ini mengubah potongan gaji: role wajib dikirim (tidak ada klien lama yang perlu dilonggarkan)
const cekIzinKirim = async (role: unknown) =>
    typeof role === "string" && role ? cekIzin(role, "bon.kirim") : "Anda tidak punya izin mengirim bon koperasi ke payroll.";

// body { bulan: "YYYY-MM" } → isi payroll bulan itu + bulan sebelumnya sebagai pembanding (null = tidak ada barisnya)
export const getBonPayrollController = async (req: Request, res: Response) => {
    const { bulan } = req.body ?? {};
    if (!FORMAT_BULAN.test(String(bulan ?? ""))) return res.status(400).json({ message: "Bulan tidak valid." });

    try {
        const bulanLalu = moment(`${bulan}-01`, "YYYY-MM-DD").subtract(1, "month").format("YYYY-MM");
        const ini = pecahBulan(bulan);
        const lalu = pecahBulan(bulanLalu);
        const [rows] = await connPayroll.query<RowDataPacket[]>(
            `SELECT koperasi_pot.ID_KAR AS kode, dt_karyawan.NM_LKP AS nama, koperasi_pot.BULAN AS bln, koperasi_pot.pot_kop AS jumlah
            FROM payroll_new.koperasi_pot
            LEFT JOIN payroll_new.dt_karyawan ON dt_karyawan.ID_KAR = koperasi_pot.ID_KAR
            WHERE (koperasi_pot.TAHUN = ? AND koperasi_pot.BULAN = ?) OR (koperasi_pot.TAHUN = ? AND koperasi_pot.BULAN = ?)`,
            [ini.tahun, ini.bln, lalu.tahun, lalu.bln]
        );

        const peta = new Map<string, { kode: string; nama: string; jumlah: number | null; jumlahLalu: number | null }>();
        for (const r of rows) {
            const kode = String(r.kode);
            const baris = peta.get(kode) ?? { kode, nama: r.nama ?? "", jumlah: null, jumlahLalu: null };
            if (Number(r.bln) === ini.bln) baris.jumlah = Number(r.jumlah ?? 0);
            else baris.jumlahLalu = Number(r.jumlah ?? 0);
            peta.set(kode, baris);
        }
        res.status(200).json({ bulan, bulanLalu, data: [...peta.values()] });
    } catch (error) {
        console.error("Get Bon Payroll Error:", error);
        res.status(400).json({ message: "Terjadi kesalahan pada server" });
    }
}

// body { bulan, items: [{ kode, jumlah }], role } — hanya karyawan yang dikirim yang berubah (baru = tambah, ada = ganti)
export const kirimBonPayrollController = async (req: Request, res: Response) => {
    const { bulan, items, role } = req.body ?? {};
    if (!FORMAT_BULAN.test(String(bulan ?? ""))) return res.status(400).json({ message: "Bulan tidak valid." });
    if (!Array.isArray(items) || items.length === 0) return res.status(400).json({ message: "Tidak ada bon yang dikirim." });
    if (items.length > MAKS_BARIS) return res.status(400).json({ message: `Maksimal ${MAKS_BARIS} karyawan sekali kirim.` });

    const daftar = new Map<number, number>();
    for (const item of items) {
        const kode = Number(item?.kode);
        const jumlah = typeof item?.jumlah === "number" ? Math.round(item.jumlah) : NaN;
        if (!Number.isInteger(kode) || kode <= 0) return res.status(400).json({ message: `NIK ${item?.kode ?? "kosong"} tidak valid.` });
        if (!Number.isFinite(jumlah) || jumlah < 0 || jumlah > MAKS_JUMLAH) return res.status(400).json({ message: `Jumlah bon NIK ${kode} tidak valid.` });
        if (daftar.has(kode)) return res.status(400).json({ message: `NIK ${kode} tercantum lebih dari sekali.` });
        daftar.set(kode, jumlah);
    }

    let connection: PoolConnection | null = null;
    try {
        const ditolak = await cekIzinKirim(role);
        if (ditolak) return res.status(403).json({ message: ditolak });

        const [karyawan] = await connPayroll.query<RowDataPacket[]>(
            `SELECT ID_KAR FROM payroll_new.dt_karyawan WHERE ID_KAR IN (?)`, [[...daftar.keys()]]
        );
        const dikenal = new Set(karyawan.map((k) => Number(k.ID_KAR)));
        const asing = [...daftar.keys()].filter((k) => !dikenal.has(k));
        if (asing.length > 0) {
            return res.status(400).json({ message: `NIK tidak ada di data karyawan payroll: ${asing.slice(0, 5).join(", ")}${asing.length > 5 ? ", dll" : ""}.` });
        }

        const { tahun, bln } = pecahBulan(bulan);
        connection = await connPayroll.getConnection();
        await connection.beginTransaction();
        await connection.query(
            `INSERT INTO payroll_new.koperasi_pot (ID_KAR, TAHUN, BULAN, pot_kop, stts) VALUES ?
            ON DUPLICATE KEY UPDATE pot_kop = VALUES(pot_kop)`,
            [[...daftar].map(([kode, jumlah]) => [kode, tahun, bln, jumlah, 0])]
        );
        await connection.commit();

        const total = [...daftar.values()].reduce((s, n) => s + n, 0);
        res.status(200).json({
            message: `Bon koperasi ${namaBulan(bulan)} terkirim ke payroll (${daftar.size} karyawan, Rp ${total.toLocaleString("id-ID")}).`,
        });
    } catch (error) {
        await connection?.rollback().catch(() => {});
        console.error("Kirim Bon Payroll Error:", error);
        res.status(400).json({ message: pesanError(error) });
    } finally {
        connection?.release();
    }
}

// body { bulan, kode, role } — hapus 1 karyawan di bulan itu saja (sistem lama menghapus semua bulan karyawan itu)
export const hapusBonPayrollController = async (req: Request, res: Response) => {
    const { bulan, kode, role } = req.body ?? {};
    if (!FORMAT_BULAN.test(String(bulan ?? ""))) return res.status(400).json({ message: "Bulan tidak valid." });
    const nik = Number(kode);
    if (!Number.isInteger(nik) || nik <= 0) return res.status(400).json({ message: "NIK tidak valid." });

    try {
        const ditolak = await cekIzinKirim(role);
        if (ditolak) return res.status(403).json({ message: ditolak });

        const { tahun, bln } = pecahBulan(bulan);
        const [hasil] = await connPayroll.query<ResultSetHeader>(
            `DELETE FROM payroll_new.koperasi_pot WHERE ID_KAR = ? AND TAHUN = ? AND BULAN = ?`, [nik, tahun, bln]
        );
        if (!hasil.affectedRows) return res.status(404).json({ message: `Bon NIK ${nik} ${namaBulan(bulan)} tidak ada di payroll.` });
        res.status(200).json({ message: `Bon NIK ${nik} ${namaBulan(bulan)} dihapus dari payroll.` });
    } catch (error) {
        console.error("Hapus Bon Payroll Error:", error);
        res.status(400).json({ message: pesanError(error) });
    }
}
