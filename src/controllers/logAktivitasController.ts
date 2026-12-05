import { Request, Response } from "express";
import connKopsas from "../config/db/kopsas";
import { RowDataPacket } from "mysql2";
import moment from "moment-timezone";

let tabelLogSiap: Promise<void> | null = null;
const siapkanTabelLog = () => {
    tabelLogSiap ??= (async () => {
        await connKopsas.query(
            `CREATE TABLE IF NOT EXISTS log_aktivitas (
                id INT NOT NULL AUTO_INCREMENT PRIMARY KEY,
                waktu DATETIME NOT NULL,
                pengguna VARCHAR(255) NULL,
                role VARCHAR(50) NULL,
                modul VARCHAR(50) NOT NULL,
                aksi VARCHAR(100) NOT NULL,
                referensi VARCHAR(100) NULL,
                keterangan VARCHAR(500) NULL,
                INDEX idx_log_aktivitas_waktu (waktu)
            ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4`
        );
    })().catch((error) => {
        tabelLogSiap = null;
        throw error;
    });
    return tabelLogSiap;
};

export interface IsiLog {
    pengguna?: string | null;
    role?: string | null;
    modul: string;
    aksi: string;
    referensi?: string | null;
    keterangan?: string | null;
}

// gagal mencatat log tidak boleh menggagalkan transaksi: error hanya ditulis ke console
export const catatLog = async (isi: IsiLog) => {
    try {
        await siapkanTabelLog();
        await connKopsas.query(
            `INSERT INTO log_aktivitas (waktu, pengguna, role, modul, aksi, referensi, keterangan) VALUES (?, ?, ?, ?, ?, ?, ?)`,
            [
                moment().tz("Asia/Jakarta").format("YYYY-MM-DD HH:mm:ss"),
                isi.pengguna?.slice(0, 255) || null,
                isi.role?.slice(0, 50) || null,
                isi.modul.slice(0, 50),
                isi.aksi.slice(0, 100),
                isi.referensi?.slice(0, 100) || null,
                isi.keterangan?.slice(0, 500) || null,
            ]
        );
    } catch (error) {
        console.error("Gagal mencatat log aktivitas:", error);
    }
};

export const getLogAktivitasController = async (req: Request, res: Response) => {
    const { tglDari, tglSampai, modul } = req.body ?? {};
    const dari = moment.tz(tglDari || moment().tz("Asia/Jakarta").subtract(6, "days").format("YYYY-MM-DD"), "Asia/Jakarta").startOf("day");
    const sampai = moment.tz(tglSampai || moment().tz("Asia/Jakarta").format("YYYY-MM-DD"), "Asia/Jakarta").endOf("day");
    if (!dari.isValid() || !sampai.isValid()) return res.status(400).json({ message: "Periode tidak valid" });

    try {
        await siapkanTabelLog();
        const [rows] = await connKopsas.query<RowDataPacket[]>(
            `SELECT id, waktu, pengguna, role, modul, aksi, referensi, keterangan
            FROM log_aktivitas
            WHERE waktu BETWEEN ? AND ? ${modul ? "AND modul = ?" : ""}
            ORDER BY waktu DESC, id DESC
            LIMIT 5000`,
            [dari.format("YYYY-MM-DD HH:mm:ss"), sampai.format("YYYY-MM-DD HH:mm:ss"), ...(modul ? [modul] : [])]
        );
        res.status(200).json({
            data: rows.map((r) => ({
                ...r,
                waktu: moment(r.waktu).tz("Asia/Jakarta").format("YYYY-MM-DD HH:mm:ss"),
            })),
        });
    } catch (error) {
        console.error("Ambil log aktivitas error:", error);
        res.status(400).json({ message: "Terjadi kesalahan pada server" });
    }
};
