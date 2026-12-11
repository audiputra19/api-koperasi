import { Request, Response } from "express";
import connKopsas from "../config/db/kopsas";
import { ResultSetHeader, RowDataPacket } from "mysql2";
import { PoolConnection } from "mysql2/promise";
import moment from "moment-timezone";
import { ambilPengaturan, cekIzin } from "./pengaturanController";

// Tagihan pulsa: dicatat per transaksi (pulsa/data, token listrik, tagihan HP/wifi/internet) lalu dipotong dari gaji.
// Bulan potongan = periode limit belanja: tanggal reset (bawaan 21) bulan sebelumnya s/d sehari sebelum tanggal reset
// bulan itu (mis. November 2026 = 21 Okt – 20 Nov 2026). Format laporan mengikuti Excel "Tagihan Pulsa <bulan>":
// TGL, NAMA, ACC (nomor tujuan), Jenis, HARGA (modal), HARGA JUAL (dipotong dari gaji), LABA, Keterangan.
// Simpan/ubah/hapus = izin "pulsa.kelola" (bawaan hanya Admin).

const MAKS_HARGA = 100_000_000;
const FORMAT_BULAN = /^\d{4}-(0[1-9]|1[0-2])$/;
const FORMAT_TANGGAL = /^\d{4}-\d{2}-\d{2}$/;
const LOCK = "kopsa_tagihan_pulsa";

let tabelPulsaSiap: Promise<void> | null = null;
const siapkanTabelPulsa = () => {
    tabelPulsaSiap ??= connKopsas.query(
        `CREATE TABLE IF NOT EXISTS tagihan_pulsa_transaksi (
            id_pulsa INT NOT NULL AUTO_INCREMENT PRIMARY KEY,
            tanggal DATE NOT NULL,
            kd_pelanggan VARCHAR(50) NOT NULL,
            nama VARCHAR(255) NULL,
            nomor VARCHAR(50) NOT NULL DEFAULT '',
            jenis VARCHAR(50) NOT NULL,
            harga DOUBLE NOT NULL DEFAULT 0,
            harga_jual DOUBLE NOT NULL DEFAULT 0,
            keterangan VARCHAR(255) NULL,
            user_buat VARCHAR(255) NULL,
            tanggal_buat DATETIME NULL,
            user_ubah VARCHAR(255) NULL,
            tanggal_ubah DATETIME NULL,
            INDEX idx_pulsa_tanggal (tanggal),
            INDEX idx_pulsa_pelanggan (kd_pelanggan, tanggal)
        ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4`
    ).then(() => undefined).catch((error) => {
        tabelPulsaSiap = null;
        throw error;
    });
    return tabelPulsaSiap;
}

const sekarangJakarta = () => moment().tz("Asia/Jakarta").format("YYYY-MM-DD HH:mm:ss");
const teks = (v: unknown, maks = 255) => String(v ?? "").trim().replace(/\s+/g, " ").slice(0, maks);
const NAMA_BULAN = ["Januari", "Februari", "Maret", "April", "Mei", "Juni", "Juli", "Agustus", "September", "Oktober", "November", "Desember"];
const namaBulan = (bulan: string) => `${NAMA_BULAN[Number(bulan.slice(5, 7)) - 1]} ${bulan.slice(0, 4)}`;

// tanggal awal & akhir bulan potongan (YYYY-MM) sesuai tanggal reset limit di Pengaturan
const periodeBulan = (bulan: string, tglReset: number) => {
    const awalBulan = moment.tz(`${bulan}-01`, "YYYY-MM-DD", "Asia/Jakarta");
    if (tglReset <= 1) {
        return { dari: awalBulan.format("YYYY-MM-DD"), sampai: awalBulan.clone().endOf("month").format("YYYY-MM-DD") };
    }
    return {
        dari: awalBulan.clone().subtract(1, "month").date(tglReset).format("YYYY-MM-DD"),
        sampai: awalBulan.clone().date(tglReset - 1).format("YYYY-MM-DD"),
    };
}

// bulan potongan dari tanggal transaksi (kebalikan periodeBulan)
const bulanDariTanggal = (tanggal: string, tglReset: number) => {
    const t = moment.tz(tanggal, "YYYY-MM-DD", "Asia/Jakarta");
    return (tglReset > 1 && t.date() >= tglReset ? t.clone().add(1, "month") : t).format("YYYY-MM");
}

const ambilTglReset = async () => Number((await ambilPengaturan()).tanggalResetLimit) || 21;

// body { bulan: "YYYY-MM", kdPelanggan? } → { bulan, dari, sampai, data: [...] } urut tanggal lalu id
export const getTagihanPulsaController = async (req: Request, res: Response) => {
    const { bulan, kdPelanggan } = req.body ?? {};
    if (!FORMAT_BULAN.test(String(bulan ?? ""))) return res.status(400).json({ message: "Bulan tidak valid." });

    try {
        await siapkanTabelPulsa();
        const { dari, sampai } = periodeBulan(bulan, await ambilTglReset());
        const [rows] = await connKopsas.query<RowDataPacket[]>(
            `SELECT id_pulsa, DATE_FORMAT(tanggal, '%Y-%m-%d') AS tanggal, kd_pelanggan, nama, nomor, jenis, harga, harga_jual,
                keterangan, user_buat, tanggal_buat, user_ubah, tanggal_ubah
            FROM tagihan_pulsa_transaksi
            WHERE tanggal BETWEEN ? AND ? ${kdPelanggan ? "AND kd_pelanggan = ?" : ""}
            ORDER BY tanggal, id_pulsa`,
            kdPelanggan ? [dari, sampai, String(kdPelanggan)] : [dari, sampai]
        );

        res.status(200).json({
            bulan,
            dari,
            sampai,
            data: rows.map((r) => ({
                idPulsa: Number(r.id_pulsa),
                tanggal: r.tanggal,
                kdPelanggan: String(r.kd_pelanggan),
                nama: r.nama ?? "",
                nomor: r.nomor ?? "",
                jenis: r.jenis ?? "",
                harga: Number(r.harga),
                hargaJual: Number(r.harga_jual),
                keterangan: r.keterangan ?? "",
                userBuat: r.user_buat ?? "",
                userUbah: r.user_ubah ?? "",
            })),
        });
    } catch (error) {
        console.error("Get Tagihan pulsa Error:", error);
        res.status(400).json({ message: "Terjadi kesalahan pada server" });
    }
}

// body { idPulsa? (ada = ubah), tanggal, kdPelanggan, nama, nomor, jenis, harga, hargaJual, keterangan, user, role }
export const simpanTagihanPulsaController = async (req: Request, res: Response) => {
    const b = req.body ?? {};
    const idPulsa = b.idPulsa ? Number(b.idPulsa) : null;
    const tanggal = teks(b.tanggal, 10);
    const kode = teks(b.kdPelanggan, 50);
    const nama = teks(b.nama);
    const nomor = teks(b.nomor, 50);
    const jenis = teks(b.jenis, 50);
    const keterangan = teks(b.keterangan);
    const harga = Math.round(Number(b.harga));
    const hargaJual = Math.round(Number(b.hargaJual));
    const user = teks(b.user) || null;

    if (idPulsa !== null && !(Number.isInteger(idPulsa) && idPulsa > 0)) return res.status(400).json({ message: "Data tidak valid." });
    if (!FORMAT_TANGGAL.test(tanggal) || !moment(tanggal, "YYYY-MM-DD", true).isValid()) return res.status(400).json({ message: "Tanggal tidak valid." });
    if (!kode) return res.status(400).json({ message: "Anggota wajib dipilih." });
    if (!jenis) return res.status(400).json({ message: "Jenis wajib dipilih." });
    if (!Number.isFinite(harga) || harga < 0 || harga > MAKS_HARGA) return res.status(400).json({ message: "Harga tidak valid." });
    if (!Number.isFinite(hargaJual) || hargaJual <= 0 || hargaJual > MAKS_HARGA) return res.status(400).json({ message: "Harga jual harus lebih dari 0." });

    let connection: PoolConnection | null = null;
    let dapatLock = false;
    try {
        await siapkanTabelPulsa();
        const ditolak = await cekIzin(b.role, "pulsa.kelola");
        if (ditolak) return res.status(403).json({ message: ditolak });

        connection = await connKopsas.getConnection();
        const [rowLock] = await connection.query<RowDataPacket[]>(`SELECT GET_LOCK(?, 10) AS dapat`, [LOCK]);
        dapatLock = Number(rowLock[0]?.dapat) === 1;
        if (!dapatLock) return res.status(503).json({ message: "Server sedang sibuk, silakan coba lagi." });

        const bulan = namaBulan(bulanDariTanggal(tanggal, await ambilTglReset()));
        const ringkas = `${nama || kode} ${jenis} Rp ${hargaJual.toLocaleString("id-ID")}`;

        if (idPulsa) {
            const [hasil] = await connection.query<ResultSetHeader>(
                `UPDATE tagihan_pulsa_transaksi SET tanggal = ?, kd_pelanggan = ?, nama = ?, nomor = ?, jenis = ?, harga = ?, harga_jual = ?,
                    keterangan = ?, user_ubah = ?, tanggal_ubah = ? WHERE id_pulsa = ?`,
                [tanggal, kode, nama || null, nomor, jenis, harga, hargaJual, keterangan || null, user, sekarangJakarta(), idPulsa]
            );
            if (!hasil.affectedRows) return res.status(404).json({ message: "Transaksi pulsa tidak ditemukan (mungkin sudah dihapus)." });
            return res.status(200).json({ message: `Tagihan pulsa ${ringkas} diubah (potongan ${bulan}).`, idPulsa });
        }

        // anti dobel: transaksi yang sama persis baru saja disimpan (klik Simpan 2x / kirim ulang setelah timeout)
        const [dobel] = await connection.query<RowDataPacket[]>(
            `SELECT id_pulsa FROM tagihan_pulsa_transaksi
            WHERE tanggal = ? AND kd_pelanggan = ? AND nomor = ? AND jenis = ? AND harga = ? AND harga_jual = ?
                AND tanggal_buat >= ? LIMIT 1`,
            [tanggal, kode, nomor, jenis, harga, hargaJual, moment().tz("Asia/Jakarta").subtract(1, "minute").format("YYYY-MM-DD HH:mm:ss")]
        );
        if (dobel.length > 0) {
            return res.status(200).json({ message: `Tagihan pulsa ${ringkas} sudah tersimpan.`, idPulsa: Number(dobel[0].id_pulsa) });
        }

        const [hasil] = await connection.query<ResultSetHeader>(
            `INSERT INTO tagihan_pulsa_transaksi (tanggal, kd_pelanggan, nama, nomor, jenis, harga, harga_jual, keterangan, user_buat, tanggal_buat)
            VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
            [tanggal, kode, nama || null, nomor, jenis, harga, hargaJual, keterangan || null, user, sekarangJakarta()]
        );
        res.status(200).json({ message: `Tagihan pulsa ${ringkas} tersimpan (potongan ${bulan}).`, idPulsa: hasil.insertId });
    } catch (error) {
        console.error("Simpan Tagihan pulsa Error:", error);
        res.status(400).json({ message: "Terjadi kesalahan pada server" });
    } finally {
        if (connection) {
            if (dapatLock) await connection.query(`SELECT RELEASE_LOCK(?)`, [LOCK]).catch(() => {});
            connection.release();
        }
    }
}

// body { idPulsa, role }
export const hapusTagihanPulsaController = async (req: Request, res: Response) => {
    const { idPulsa, role } = req.body ?? {};
    const id = Number(idPulsa);
    if (!Number.isInteger(id) || id <= 0) return res.status(400).json({ message: "Data tidak valid." });

    try {
        await siapkanTabelPulsa();
        const ditolak = await cekIzin(role, "pulsa.kelola");
        if (ditolak) return res.status(403).json({ message: ditolak });

        const [hasil] = await connKopsas.query<ResultSetHeader>(`DELETE FROM tagihan_pulsa_transaksi WHERE id_pulsa = ?`, [id]);
        if (!hasil.affectedRows) return res.status(404).json({ message: "Transaksi pulsa tidak ditemukan (mungkin sudah dihapus)." });
        res.status(200).json({ message: "Tagihan pulsa berhasil dihapus." });
    } catch (error) {
        console.error("Hapus Tagihan pulsa Error:", error);
        res.status(400).json({ message: "Terjadi kesalahan pada server" });
    }
}
