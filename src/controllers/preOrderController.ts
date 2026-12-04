import { Request, Response } from "express";
import connKopsas from "../config/db/kopsas";
import { ResultSetHeader, RowDataPacket } from "mysql2";
import { PoolConnection } from "mysql2/promise";
import moment from "moment-timezone";
import { generateNomorDokumen, tambahKolomJikaBelumAda } from "./kasirController";

// Pre order (marketplace):
// 1. Admin/Kasir membuat pre order: judul, periode (mulai - selesai), daftar item,
//    kuota total (0 = tanpa batas) & maksimal per anggota (0 = tanpa batas). Harga = harga jual item (Daftar Item).
// 2. Selama periode berlangsung anggota mengisi qty. 1 anggota = 1 pesanan per pre order (bisa diubah/dibatalkan selama periode).
// 3. Saat anggota mengambil barang, kasir memproses pesanan jadi penjualan lewat /input-kasir + idPesananPo
//    (harga dihitung ulang dengan harga jual terbaru saat diproses).

// tabel pre order dibuat otomatis kalau belum ada
let tabelPreOrderSiap: Promise<void> | null = null;
export const siapkanTabelPreOrder = () => {
    tabelPreOrderSiap ??= (async () => {
        await connKopsas.query(
            `CREATE TABLE IF NOT EXISTS pre_order (
                id_po INT NOT NULL AUTO_INCREMENT PRIMARY KEY,
                no_po VARCHAR(30) NOT NULL,
                judul VARCHAR(255) NOT NULL,
                keterangan TEXT NULL,
                tanggal_mulai DATETIME NOT NULL,
                tanggal_selesai DATETIME NOT NULL,
                status VARCHAR(20) NOT NULL DEFAULT 'aktif',
                user_buat VARCHAR(255) NULL,
                tanggal_buat DATETIME NULL,
                user_ubah VARCHAR(255) NULL,
                tanggal_ubah DATETIME NULL,
                UNIQUE INDEX idx_po_nomor (no_po),
                INDEX idx_po_periode (tanggal_mulai, tanggal_selesai)
            ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4`
        );
        await connKopsas.query(
            `CREATE TABLE IF NOT EXISTS pre_order_item (
                id INT NOT NULL AUTO_INCREMENT PRIMARY KEY,
                id_po INT NOT NULL,
                kd_item VARCHAR(50) NOT NULL,
                nama_item VARCHAR(255) NULL,
                jenis VARCHAR(100) NULL,
                satuan VARCHAR(50) NULL,
                kuota DOUBLE NOT NULL DEFAULT 0,
                maks_per_anggota DOUBLE NOT NULL DEFAULT 0,
                UNIQUE INDEX idx_po_item (id_po, kd_item)
            ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4`
        );
        await connKopsas.query(
            `CREATE TABLE IF NOT EXISTS pre_order_pesanan (
                id_pesanan INT NOT NULL AUTO_INCREMENT PRIMARY KEY,
                no_pesanan VARCHAR(30) NOT NULL,
                id_po INT NOT NULL,
                tanggal DATETIME NOT NULL,
                tanggal_ubah DATETIME NULL,
                kd_pelanggan VARCHAR(50) NOT NULL,
                nama_pelanggan VARCHAR(255) NULL,
                sumber VARCHAR(20) NULL,
                total DOUBLE NOT NULL DEFAULT 0,
                catatan VARCHAR(255) NULL,
                status VARCHAR(20) NOT NULL DEFAULT 'menunggu',
                id_transaksi VARCHAR(50) NULL,
                user_proses VARCHAR(255) NULL,
                tanggal_proses DATETIME NULL,
                user_input VARCHAR(255) NULL,
                UNIQUE INDEX idx_pesanan_nomor (no_pesanan),
                INDEX idx_pesanan_po (id_po, status),
                INDEX idx_pesanan_pelanggan (kd_pelanggan)
            ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4`
        );
        await connKopsas.query(
            `CREATE TABLE IF NOT EXISTS pre_order_pesanan_detail (
                id INT NOT NULL AUTO_INCREMENT PRIMARY KEY,
                id_pesanan INT NOT NULL,
                kd_item VARCHAR(50) NOT NULL,
                nama_item VARCHAR(255) NULL,
                jenis VARCHAR(100) NULL,
                jumlah DOUBLE NOT NULL DEFAULT 0,
                satuan VARCHAR(50) NULL,
                harga DOUBLE NOT NULL DEFAULT 0,
                INDEX idx_pesanan_detail (id_pesanan)
            ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4`
        );

        // user_input = kasir/admin yang menginput pesanan atas nama anggota (kosong = diisi anggota sendiri)
        await tambahKolomJikaBelumAda('pre_order_pesanan', 'user_input', 'VARCHAR(255) NULL AFTER tanggal_proses');
    })().catch((error) => {
        tabelPreOrderSiap = null;
        throw error;
    });
    return tabelPreOrderSiap;
}

// harga jual aktif (baris harga_item terbaru) per item
export const ambilHargaJual = async (connection: PoolConnection | typeof connKopsas, daftarKode: string[]) => {
    if (daftarKode.length === 0) return new Map<string, number>();
    const [rows] = await connection.query<RowDataPacket[]>(
        `SELECT hi.kd_item, hi.harga_jual
        FROM harga_item hi
        JOIN (
            SELECT kd_item, MAX(tanggal) AS tanggal
            FROM harga_item
            WHERE kd_item IN (?)
            GROUP BY kd_item
        ) hm ON hm.kd_item = hi.kd_item AND hm.tanggal = hi.tanggal`,
        [daftarKode]
    );
    return new Map(rows.map((row) => [String(row.kd_item), Number(row.harga_jual ?? 0)]));
}

const sekarangJakarta = () => moment().tz("Asia/Jakarta").format("YYYY-MM-DD HH:mm:ss");

const formatTanggalDb = (tanggal: unknown) =>
    moment(tanggal as Date).tz("Asia/Jakarta").format("YYYY-MM-DD HH:mm:ss");

// status yang dilihat user: akan_datang | berlangsung | berakhir | ditutup | batal
const hitungStatusPeriode = (po: RowDataPacket, sekarang: string) => {
    if (po.status !== 'aktif') return po.status;
    if (sekarang < formatTanggalDb(po.tanggal_mulai)) return 'akan_datang';
    if (sekarang > formatTanggalDb(po.tanggal_selesai)) return 'berakhir';
    return 'berlangsung';
}

// jumlah yang sudah dipesan per item (pesanan menunggu + selesai), opsional tanpa 1 pesanan tertentu
const ambilTerpesan = async (connection: PoolConnection, idPo: number, kecualiIdPesanan?: number) => {
    const [rows] = await connection.query<RowDataPacket[]>(
        `SELECT d.kd_item, SUM(d.jumlah) AS jumlah
        FROM pre_order_pesanan_detail d
        JOIN pre_order_pesanan p ON p.id_pesanan = d.id_pesanan
        WHERE p.id_po = ? AND p.status IN ('menunggu', 'selesai') AND p.id_pesanan <> ?
        GROUP BY d.kd_item`,
        [idPo, kecualiIdPesanan ?? 0]
    );
    return new Map(rows.map((row) => [String(row.kd_item), Number(row.jumlah)]));
}

const ambilLock = async (connection: PoolConnection) => {
    const [rowLock] = await connection.query<RowDataPacket[]>(
        `SELECT GET_LOCK('kopsa_pre_order', 10) AS dapat`
    );
    return Number(rowLock[0]?.dapat) === 1;
}

const lepasLock = async (connection: PoolConnection | null) => {
    await connection?.query(`SELECT RELEASE_LOCK('kopsa_pre_order')`).catch(() => {});
}

export const getPreOrderController = async (req: Request, res: Response) => {
    const { berlangsung, idPo } = req.body;

    try {
        await siapkanTabelPreOrder();
        const sekarang = sekarangJakarta();

        const kondisi: string[] = [];
        const params: unknown[] = [];

        if (idPo) {
            kondisi.push(`id_po = ?`);
            params.push(idPo);
        }
        if (berlangsung) {
            kondisi.push(`status = 'aktif' AND tanggal_mulai <= ? AND tanggal_selesai >= ?`);
            params.push(sekarang, sekarang);
        }

        const [rowsPo] = await connKopsas.query<RowDataPacket[]>(
            `SELECT * FROM pre_order
            ${kondisi.length > 0 ? `WHERE ${kondisi.join(' AND ')}` : ''}
            ORDER BY tanggal_mulai DESC, id_po DESC`,
            params
        );

        const daftarId = rowsPo.map((row) => row.id_po);
        let rowsItem: RowDataPacket[] = [];
        let rowsTerpesan: RowDataPacket[] = [];
        let rowsRingkas: RowDataPacket[] = [];
        let hargaJual = new Map<string, number>();

        if (daftarId.length > 0) {
            [[rowsItem], [rowsTerpesan], [rowsRingkas]] = await Promise.all([
                connKopsas.query<RowDataPacket[]>(
                    `SELECT * FROM pre_order_item WHERE id_po IN (?) ORDER BY id`,
                    [daftarId]
                ),
                connKopsas.query<RowDataPacket[]>(
                    `SELECT p.id_po, d.kd_item, SUM(d.jumlah) AS jumlah
                    FROM pre_order_pesanan_detail d
                    JOIN pre_order_pesanan p ON p.id_pesanan = d.id_pesanan
                    WHERE p.id_po IN (?) AND p.status IN ('menunggu', 'selesai')
                    GROUP BY p.id_po, d.kd_item`,
                    [daftarId]
                ),
                connKopsas.query<RowDataPacket[]>(
                    `SELECT id_po,
                        SUM(status = 'menunggu') AS menunggu,
                        SUM(status = 'selesai') AS selesai,
                        SUM(CASE WHEN status IN ('menunggu', 'selesai') THEN total ELSE 0 END) AS total_nilai
                    FROM pre_order_pesanan
                    WHERE id_po IN (?)
                    GROUP BY id_po`,
                    [daftarId]
                ),
            ]);
            hargaJual = await ambilHargaJual(connKopsas, [...new Set(rowsItem.map((item) => String(item.kd_item)))]);
        }

        const dataPo = rowsPo.map((po) => {
            const ringkas = rowsRingkas.find((row) => row.id_po === po.id_po);

            return {
                idPo: po.id_po,
                noPo: po.no_po,
                judul: po.judul,
                keterangan: po.keterangan,
                tanggalMulai: po.tanggal_mulai,
                tanggalSelesai: po.tanggal_selesai,
                status: hitungStatusPeriode(po, sekarang),
                userBuat: po.user_buat,
                tanggalBuat: po.tanggal_buat,
                userUbah: po.user_ubah,
                tanggalUbah: po.tanggal_ubah,
                pesananMenunggu: Number(ringkas?.menunggu ?? 0),
                pesananSelesai: Number(ringkas?.selesai ?? 0),
                totalNilai: Number(ringkas?.total_nilai ?? 0),
                items: rowsItem
                    .filter((item) => item.id_po === po.id_po)
                    .map((item) => ({
                        kodeItem: item.kd_item,
                        namaItem: item.nama_item,
                        jenis: item.jenis,
                        satuan: item.satuan,
                        harga: hargaJual.get(String(item.kd_item)) ?? 0,
                        kuota: Number(item.kuota),
                        maksPerAnggota: Number(item.maks_per_anggota),
                        terpesan: Number(
                            rowsTerpesan.find((row) => row.id_po === po.id_po && String(row.kd_item) === String(item.kd_item))?.jumlah ?? 0
                        ),
                    })),
            };
        });

        res.status(200).json(dataPo);
    } catch (error) {
        console.error(error);
        res.status(400).json({ message: 'Terjadi kesalahan pada server' });
    }
}

// buat baru (tanpa idPo) atau ubah pre order
export const inputPreOrderController = async (req: Request, res: Response) => {
    const { idPo, judul, keterangan, tanggalMulai, tanggalSelesai, items, user } = req.body;

    const mulai = moment.tz(String(tanggalMulai ?? ''), ["YYYY-MM-DDTHH:mm", "YYYY-MM-DD HH:mm:ss", "YYYY-MM-DD HH:mm"], true, "Asia/Jakarta");
    const selesai = moment.tz(String(tanggalSelesai ?? ''), ["YYYY-MM-DDTHH:mm", "YYYY-MM-DD HH:mm:ss", "YYYY-MM-DD HH:mm"], true, "Asia/Jakarta");

    if (!String(judul ?? '').trim()) {
        return res.status(400).json({ message: "Judul pre order wajib diisi." });
    }
    if (!mulai.isValid() || !selesai.isValid()) {
        return res.status(400).json({ message: "Periode pre order belum lengkap." });
    }
    if (!selesai.isAfter(mulai)) {
        return res.status(400).json({ message: "Tanggal selesai harus setelah tanggal mulai." });
    }
    if (!Array.isArray(items) || items.length === 0) {
        return res.status(400).json({ message: "Pilih minimal 1 item untuk pre order." });
    }

    const daftarItem = items.map((item: any) => ({
        kodeItem: String(item.kodeItem),
        kuota: Number(item.kuota || 0),
        maksPerAnggota: Number(item.maksPerAnggota || 0),
    }));
    const daftarKode = daftarItem.map((item) => item.kodeItem);

    if (new Set(daftarKode).size !== daftarKode.length) {
        return res.status(400).json({ message: "Ada item yang dipilih lebih dari sekali." });
    }
    for (const item of daftarItem) {
        if (!Number.isInteger(item.kuota) || item.kuota < 0 || !Number.isInteger(item.maksPerAnggota) || item.maksPerAnggota < 0) {
            return res.status(400).json({ message: "Kuota dan maksimal per anggota harus bilangan bulat (0 = tanpa batas)." });
        }
        if (item.kuota > 0 && item.maksPerAnggota > item.kuota) {
            return res.status(400).json({ message: "Maksimal per anggota tidak boleh melebihi kuota." });
        }
    }

    let connection: PoolConnection | null = null;
    let lockDidapat = false;

    try {
        await siapkanTabelPreOrder();
        connection = await connKopsas.getConnection();

        lockDidapat = await ambilLock(connection);
        if (!lockDidapat) {
            return res.status(503).json({ message: "Server sedang sibuk, pre order belum tersimpan. Silakan coba lagi." });
        }

        await connection.beginTransaction();

        const [rowsItemDb] = await connection.query<RowDataPacket[]>(
            `SELECT kode, nama, jenis, satuan FROM items WHERE kode IN (?)`,
            [daftarKode]
        );
        const itemDb = new Map(rowsItemDb.map((row) => [String(row.kode), row]));
        const kodeTidakAda = daftarKode.find((kode) => !itemDb.has(kode));
        if (kodeTidakAda) {
            await connection.rollback();
            return res.status(400).json({ message: `Item dengan kode ${kodeTidakAda} tidak ditemukan.` });
        }

        const hargaJual = await ambilHargaJual(connection, daftarKode);
        const tanpaHarga = daftarKode.find((kode) => !((hargaJual.get(kode) ?? 0) > 0));
        if (tanpaHarga) {
            await connection.rollback();
            return res.status(400).json({ message: `"${itemDb.get(tanpaHarga)?.nama}" belum punya harga jual. Atur dulu di Daftar Item.` });
        }

        const sekarang = sekarangJakarta();
        const nilaiHeader = [
            String(judul).trim(),
            String(keterangan ?? '').trim() || null,
            mulai.format("YYYY-MM-DD HH:mm:ss"),
            selesai.format("YYYY-MM-DD HH:mm:ss"),
        ];

        let idPoSimpan = Number(idPo) || 0;
        let noPo = '';

        if (idPoSimpan) {
            const [rowPo] = await connection.query<RowDataPacket[]>(
                `SELECT * FROM pre_order WHERE id_po = ? FOR UPDATE`,
                [idPoSimpan]
            );
            const po = rowPo[0];

            if (!po) {
                await connection.rollback();
                return res.status(400).json({ message: "Pre order tidak ditemukan." });
            }
            if (po.status === 'batal') {
                await connection.rollback();
                return res.status(400).json({ message: "Pre order sudah dibatalkan, tidak bisa diubah." });
            }
            noPo = po.no_po;

            // item yang sudah dipesan tidak boleh dihapus & kuotanya tidak boleh di bawah jumlah yang sudah dipesan
            const terpesan = await ambilTerpesan(connection, idPoSimpan);
            const [rowsItemLama] = await connection.query<RowDataPacket[]>(
                `SELECT kd_item, nama_item FROM pre_order_item WHERE id_po = ?`,
                [idPoSimpan]
            );

            for (const lama of rowsItemLama) {
                if (!daftarKode.includes(String(lama.kd_item)) && (terpesan.get(String(lama.kd_item)) ?? 0) > 0) {
                    await connection.rollback();
                    return res.status(400).json({ message: `"${lama.nama_item}" sudah dipesan anggota, tidak bisa dihapus dari pre order.` });
                }
            }
            for (const item of daftarItem) {
                const sudah = terpesan.get(item.kodeItem) ?? 0;
                if (item.kuota > 0 && item.kuota < sudah) {
                    await connection.rollback();
                    return res.status(400).json({ message: `Kuota "${itemDb.get(item.kodeItem)?.nama}" minimal ${sudah} (sudah dipesan anggota).` });
                }
            }

            await connection.query(
                `UPDATE pre_order
                SET judul = ?, keterangan = ?, tanggal_mulai = ?, tanggal_selesai = ?, user_ubah = ?, tanggal_ubah = ?
                WHERE id_po = ?`,
                [...nilaiHeader, user, sekarang, idPoSimpan]
            );

            await connection.query(
                `DELETE FROM pre_order_item WHERE id_po = ? AND kd_item NOT IN (?)`,
                [idPoSimpan, daftarKode]
            );
        } else {
            noPo = await generateNomorDokumen(connection, 'pre_order', 'no_po', 'PO');

            const [hasil] = await connection.query<ResultSetHeader>(
                `INSERT INTO pre_order
                (no_po, judul, keterangan, tanggal_mulai, tanggal_selesai, status, user_buat, tanggal_buat)
                VALUES (?, ?, ?, ?, ?, 'aktif', ?, ?)`,
                [noPo, ...nilaiHeader, user, sekarang]
            );
            idPoSimpan = hasil.insertId;
        }

        await connection.query(
            `INSERT INTO pre_order_item
            (id_po, kd_item, nama_item, jenis, satuan, kuota, maks_per_anggota)
            VALUES ?
            ON DUPLICATE KEY UPDATE
                nama_item = VALUES(nama_item), jenis = VALUES(jenis), satuan = VALUES(satuan),
                kuota = VALUES(kuota), maks_per_anggota = VALUES(maks_per_anggota)`,
            [daftarItem.map((item) => {
                const db = itemDb.get(item.kodeItem)!;
                return [idPoSimpan, item.kodeItem, db.nama, db.jenis, db.satuan, item.kuota, item.maksPerAnggota];
            })]
        );

        await connection.commit();
        res.status(200).json({
            message: idPo ? `Pre order ${noPo} berhasil diubah.` : `Pre order ${noPo} berhasil dibuat.`,
            idPo: idPoSimpan,
            noPo,
        });
    } catch (error) {
        await connection?.rollback();
        console.error(error);
        res.status(400).json({ message: 'Terjadi kesalahan pada server, pre order belum tersimpan' });
    } finally {
        if (lockDidapat) await lepasLock(connection);
        connection?.release();
    }
}

// aksi: tutup (hentikan sebelum periode selesai) | buka (aktifkan lagi) | batal (pesanan yang menunggu ikut batal)
export const statusPreOrderController = async (req: Request, res: Response) => {
    const { idPo, aksi, user } = req.body;

    if (!['tutup', 'buka', 'batal'].includes(aksi)) {
        return res.status(400).json({ message: "Aksi tidak dikenal." });
    }

    let connection: PoolConnection | null = null;
    let lockDidapat = false;

    try {
        await siapkanTabelPreOrder();
        connection = await connKopsas.getConnection();

        lockDidapat = await ambilLock(connection);
        if (!lockDidapat) {
            return res.status(503).json({ message: "Server sedang sibuk, silakan coba lagi." });
        }

        await connection.beginTransaction();

        const [rowPo] = await connection.query<RowDataPacket[]>(
            `SELECT * FROM pre_order WHERE id_po = ? FOR UPDATE`,
            [idPo]
        );
        const po = rowPo[0];

        if (!po) {
            await connection.rollback();
            return res.status(400).json({ message: "Pre order tidak ditemukan." });
        }
        if (po.status === 'batal') {
            await connection.rollback();
            return res.status(400).json({ message: "Pre order sudah dibatalkan." });
        }

        const sekarang = sekarangJakarta();
        let statusBaru = po.status;
        let pesan = '';

        if (aksi === 'tutup') {
            if (po.status === 'ditutup') {
                await connection.rollback();
                return res.status(200).json({ message: `Pre order ${po.no_po} sudah ditutup.` });
            }
            statusBaru = 'ditutup';
            pesan = `Pre order ${po.no_po} ditutup. Anggota tidak bisa memesan lagi.`;
        } else if (aksi === 'buka') {
            if (po.status === 'aktif') {
                await connection.rollback();
                return res.status(200).json({ message: `Pre order ${po.no_po} sudah aktif.` });
            }
            if (sekarang > formatTanggalDb(po.tanggal_selesai)) {
                await connection.rollback();
                return res.status(400).json({ message: "Periode pre order sudah lewat. Ubah dulu tanggal selesai, lalu buka kembali." });
            }
            statusBaru = 'aktif';
            pesan = `Pre order ${po.no_po} dibuka kembali.`;
        } else {
            statusBaru = 'batal';
            const [hasil] = await connection.query<ResultSetHeader>(
                `UPDATE pre_order_pesanan
                SET status = 'batal', user_proses = ?, tanggal_proses = ?
                WHERE id_po = ? AND status = 'menunggu'`,
                [user, sekarang, idPo]
            );
            pesan = `Pre order ${po.no_po} dibatalkan${hasil.affectedRows > 0 ? `, ${hasil.affectedRows} pesanan anggota ikut dibatalkan` : ''}.`;
        }

        await connection.query(
            `UPDATE pre_order SET status = ?, user_ubah = ?, tanggal_ubah = ? WHERE id_po = ?`,
            [statusBaru, user, sekarang, idPo]
        );

        await connection.commit();
        res.status(200).json({ message: pesan });
    } catch (error) {
        await connection?.rollback();
        console.error(error);
        res.status(400).json({ message: 'Terjadi kesalahan pada server' });
    } finally {
        if (lockDidapat) await lepasLock(connection);
        connection?.release();
    }
}

export const getPesananPreOrderController = async (req: Request, res: Response) => {
    const { idPo, kdPelanggan, status } = req.body;

    try {
        await siapkanTabelPreOrder();

        const kondisi: string[] = [];
        const params: unknown[] = [];

        if (idPo) {
            kondisi.push(`p.id_po = ?`);
            params.push(idPo);
        }
        if (kdPelanggan) {
            kondisi.push(`p.kd_pelanggan = ?`);
            params.push(kdPelanggan);
        }
        if (status) {
            kondisi.push(`p.status = ?`);
            params.push(status);
        }

        const [rowsPesanan] = await connKopsas.query<RowDataPacket[]>(
            `SELECT p.*, po.no_po, po.judul
            FROM pre_order_pesanan p
            JOIN pre_order po ON po.id_po = p.id_po
            ${kondisi.length > 0 ? `WHERE ${kondisi.join(' AND ')}` : ''}
            ORDER BY p.tanggal DESC, p.id_pesanan DESC`,
            params
        );

        const daftarId = rowsPesanan.map((row) => row.id_pesanan);
        let rowsDetail: RowDataPacket[] = [];
        if (daftarId.length > 0) {
            [rowsDetail] = await connKopsas.query<RowDataPacket[]>(
                `SELECT * FROM pre_order_pesanan_detail WHERE id_pesanan IN (?) ORDER BY id`,
                [daftarId]
            );
        }

        const dataPesanan = rowsPesanan.map((pesanan) => ({
            idPesanan: pesanan.id_pesanan,
            noPesanan: pesanan.no_pesanan,
            idPo: pesanan.id_po,
            noPo: pesanan.no_po,
            judulPo: pesanan.judul,
            tanggal: pesanan.tanggal,
            tanggalUbah: pesanan.tanggal_ubah,
            kdPelanggan: pesanan.kd_pelanggan,
            namaPelanggan: pesanan.nama_pelanggan,
            sumber: pesanan.sumber,
            total: Number(pesanan.total),
            catatan: pesanan.catatan,
            status: pesanan.status,
            idTransaksi: pesanan.id_transaksi,
            userProses: pesanan.user_proses,
            tanggalProses: pesanan.tanggal_proses,
            userInput: pesanan.user_input,
            items: rowsDetail
                .filter((detail) => detail.id_pesanan === pesanan.id_pesanan)
                .map((detail) => ({
                    kodeItem: detail.kd_item,
                    namaItem: detail.nama_item,
                    jenis: detail.jenis,
                    jumlah: Number(detail.jumlah),
                    satuan: detail.satuan,
                    harga: Number(detail.harga),
                })),
        }));

        res.status(200).json(dataPesanan);
    } catch (error) {
        console.error(error);
        res.status(400).json({ message: 'Terjadi kesalahan pada server' });
    }
}

// anggota mengisi / mengubah pesanan (1 pesanan per anggota per pre order)
export const inputPesananPreOrderController = async (req: Request, res: Response) => {
    const { idPo, dataPelanggan, items, catatan, userInput } = req.body;

    if (!dataPelanggan?.kodePelanggan) {
        return res.status(400).json({ message: "Data anggota tidak ditemukan." });
    }
    if (!Array.isArray(items)) {
        return res.status(400).json({ message: "Isi jumlah pesanan terlebih dahulu." });
    }

    const jumlahPerItem = new Map<string, number>();
    for (const item of items) {
        const jumlah = Number(item.jumlah);
        if (!Number.isInteger(jumlah) || jumlah < 0) {
            return res.status(400).json({ message: "Jumlah pesanan harus bilangan bulat." });
        }
        if (jumlah > 0) {
            const kode = String(item.kodeItem);
            jumlahPerItem.set(kode, (jumlahPerItem.get(kode) ?? 0) + jumlah);
        }
    }
    if (jumlahPerItem.size === 0) {
        return res.status(400).json({ message: "Isi jumlah minimal 1 item." });
    }

    let connection: PoolConnection | null = null;
    let lockDidapat = false;

    try {
        await siapkanTabelPreOrder();
        connection = await connKopsas.getConnection();

        // satu per satu agar kuota tidak terlewati & nomor pesanan tidak dobel
        lockDidapat = await ambilLock(connection);
        if (!lockDidapat) {
            return res.status(503).json({ message: "Server sedang sibuk, pesanan belum terkirim. Silakan coba lagi." });
        }

        await connection.beginTransaction();

        const [rowPo] = await connection.query<RowDataPacket[]>(
            `SELECT * FROM pre_order WHERE id_po = ? FOR UPDATE`,
            [idPo]
        );
        const po = rowPo[0];
        const sekarang = sekarangJakarta();

        if (!po) {
            await connection.rollback();
            return res.status(400).json({ message: "Pre order tidak ditemukan." });
        }
        const statusPeriode = hitungStatusPeriode(po, sekarang);
        if (statusPeriode !== 'berlangsung') {
            await connection.rollback();
            return res.status(400).json({
                message: statusPeriode === 'akan_datang'
                    ? "Periode pre order belum dimulai."
                    : "Periode pre order sudah berakhir, pesanan tidak bisa dikirim/diubah."
            });
        }

        const [rowsItemPo] = await connection.query<RowDataPacket[]>(
            `SELECT * FROM pre_order_item WHERE id_po = ?`,
            [idPo]
        );
        const itemPo = new Map(rowsItemPo.map((row) => [String(row.kd_item), row]));

        const [rowPesananLama] = await connection.query<RowDataPacket[]>(
            `SELECT * FROM pre_order_pesanan
            WHERE id_po = ? AND kd_pelanggan = ? AND status = 'menunggu'
            LIMIT 1 FOR UPDATE`,
            [idPo, dataPelanggan.kodePelanggan]
        );
        const pesananLama = rowPesananLama[0];

        // pesanan lain di pre order ini (termasuk milik anggota ini yang sudah selesai diproses)
        const terpesanLain = await ambilTerpesan(connection, Number(idPo), pesananLama?.id_pesanan);
        const [rowsMilikSendiri] = await connection.query<RowDataPacket[]>(
            `SELECT d.kd_item, SUM(d.jumlah) AS jumlah
            FROM pre_order_pesanan_detail d
            JOIN pre_order_pesanan p ON p.id_pesanan = d.id_pesanan
            WHERE p.id_po = ? AND p.kd_pelanggan = ? AND p.status = 'selesai'
            GROUP BY d.kd_item`,
            [idPo, dataPelanggan.kodePelanggan]
        );
        const sudahDiambil = new Map(rowsMilikSendiri.map((row) => [String(row.kd_item), Number(row.jumlah)]));

        for (const [kode, jumlah] of jumlahPerItem) {
            const item = itemPo.get(kode);
            if (!item) {
                await connection.rollback();
                return res.status(400).json({ message: `Item dengan kode ${kode} tidak termasuk pre order ini.` });
            }

            const maks = Number(item.maks_per_anggota);
            const totalAnggota = jumlah + (sudahDiambil.get(kode) ?? 0);
            if (maks > 0 && totalAnggota > maks) {
                await connection.rollback();
                return res.status(400).json({ message: `"${item.nama_item}" maksimal ${maks} ${item.satuan ?? ''} per anggota.` });
            }

            const kuota = Number(item.kuota);
            const sisa = kuota - (terpesanLain.get(kode) ?? 0);
            if (kuota > 0 && jumlah > sisa) {
                await connection.rollback();
                return res.status(400).json({
                    message: sisa > 0
                        ? `Sisa kuota "${item.nama_item}" tinggal ${sisa} ${item.satuan ?? ''}.`
                        : `Kuota "${item.nama_item}" sudah habis.`
                });
            }
        }

        // harga = harga jual saat ini (perkiraan); dihitung ulang dengan harga terbaru saat kasir memproses
        const hargaJual = await ambilHargaJual(connection, [...jumlahPerItem.keys()]);
        const tanpaHarga = [...jumlahPerItem.keys()].find((kode) => !((hargaJual.get(kode) ?? 0) > 0));
        if (tanpaHarga) {
            await connection.rollback();
            return res.status(400).json({ message: `Harga "${itemPo.get(tanpaHarga)?.nama_item}" belum diatur, hubungi kasir.` });
        }
        const detail = [...jumlahPerItem].map(([kode, jumlah]) => {
            const item = itemPo.get(kode)!;
            return { kode, nama: item.nama_item, jenis: item.jenis, jumlah, satuan: item.satuan, harga: hargaJual.get(kode) ?? 0 };
        });
        const total = detail.reduce((sum, item) => sum + item.jumlah * item.harga, 0);
        const catatanBersih = String(catatan ?? '').trim().slice(0, 255) || null;

        let idPesanan: number;
        let noPesanan: string;

        if (pesananLama) {
            idPesanan = pesananLama.id_pesanan;
            noPesanan = pesananLama.no_pesanan;

            await connection.query(
                `UPDATE pre_order_pesanan
                SET total = ?, catatan = ?, tanggal_ubah = ?, nama_pelanggan = ?, sumber = ?, user_input = ?
                WHERE id_pesanan = ?`,
                [total, catatanBersih, sekarang, dataPelanggan.namaPelanggan, dataPelanggan.sumberPelanggan, userInput || null, idPesanan]
            );
            await connection.query(`DELETE FROM pre_order_pesanan_detail WHERE id_pesanan = ?`, [idPesanan]);
        } else {
            noPesanan = await generateNomorDokumen(connection, 'pre_order_pesanan', 'no_pesanan', 'PSN');

            const [hasil] = await connection.query<ResultSetHeader>(
                `INSERT INTO pre_order_pesanan
                (no_pesanan, id_po, tanggal, kd_pelanggan, nama_pelanggan, sumber, total, catatan, status, user_input)
                VALUES (?, ?, ?, ?, ?, ?, ?, ?, 'menunggu', ?)`,
                [noPesanan, idPo, sekarang, dataPelanggan.kodePelanggan, dataPelanggan.namaPelanggan, dataPelanggan.sumberPelanggan, total, catatanBersih, userInput || null]
            );
            idPesanan = hasil.insertId;
        }

        await connection.query(
            `INSERT INTO pre_order_pesanan_detail
            (id_pesanan, kd_item, nama_item, jenis, jumlah, satuan, harga)
            VALUES ?`,
            [detail.map((item) => [idPesanan, item.kode, item.nama, item.jenis, item.jumlah, item.satuan, item.harga])]
        );

        await connection.commit();
        res.status(200).json({
            message: pesananLama
                ? `Pesanan ${noPesanan} berhasil diubah.`
                : `Pesanan pre order terkirim (No. ${noPesanan}).`,
            idPesanan,
            noPesanan,
        });
    } catch (error) {
        await connection?.rollback();
        console.error(error);
        res.status(400).json({ message: 'Terjadi kesalahan pada server, pesanan belum terkirim' });
    } finally {
        if (lockDidapat) await lepasLock(connection);
        connection?.release();
    }
}

// batal pesanan: anggota (kirim kdPelanggan) hanya pesanan sendiri & selama periode berlangsung; admin/kasir kapan saja selama belum diproses
export const batalPesananPreOrderController = async (req: Request, res: Response) => {
    const { idPesanan, user, kdPelanggan } = req.body;

    try {
        await siapkanTabelPreOrder();

        const [rowPesanan] = await connKopsas.query<RowDataPacket[]>(
            `SELECT p.*, po.status AS status_po, po.tanggal_mulai, po.tanggal_selesai
            FROM pre_order_pesanan p
            JOIN pre_order po ON po.id_po = p.id_po
            WHERE p.id_pesanan = ?`,
            [idPesanan]
        );
        const pesanan = rowPesanan[0];

        if (!pesanan) return res.status(400).json({ message: "Pesanan tidak ditemukan." });

        if (kdPelanggan) {
            if (String(pesanan.kd_pelanggan) !== String(kdPelanggan)) {
                return res.status(400).json({ message: "Pesanan tidak ditemukan." });
            }
            const statusPeriode = hitungStatusPeriode({ ...pesanan, status: pesanan.status_po } as RowDataPacket, sekarangJakarta());
            if (pesanan.status === 'menunggu' && statusPeriode !== 'berlangsung') {
                return res.status(400).json({ message: "Periode pre order sudah berakhir, pembatalan hubungi kasir/admin." });
            }
        }

        const [hasil] = await connKopsas.query<ResultSetHeader>(
            `UPDATE pre_order_pesanan
            SET status = 'batal', user_proses = ?, tanggal_proses = ?
            WHERE id_pesanan = ? AND status = 'menunggu'`,
            [user, sekarangJakarta(), idPesanan]
        );

        if (hasil.affectedRows === 0) {
            if (pesanan.status === 'batal') return res.status(200).json({ message: `Pesanan ${pesanan.no_pesanan} sudah dibatalkan.` });
            return res.status(400).json({ message: `Pesanan sudah diproses jadi penjualan (No. ${pesanan.id_transaksi}), tidak bisa dibatalkan.` });
        }

        res.status(200).json({ message: `Pesanan ${pesanan.no_pesanan} dibatalkan.` });
    } catch (error) {
        console.error(error);
        res.status(400).json({ message: 'Terjadi kesalahan pada server' });
    }
}

// hapus pre order beserta item & pesanannya; ditolak kalau sudah ada pesanan yang diproses jadi penjualan
export const deletePreOrderController = async (req: Request, res: Response) => {
    const { idPo } = req.body;

    let connection: PoolConnection | null = null;
    let lockDidapat = false;

    try {
        await siapkanTabelPreOrder();
        connection = await connKopsas.getConnection();

        lockDidapat = await ambilLock(connection);
        if (!lockDidapat) {
            return res.status(503).json({ message: "Server sedang sibuk, silakan coba lagi." });
        }

        await connection.beginTransaction();

        const [rowPo] = await connection.query<RowDataPacket[]>(
            `SELECT * FROM pre_order WHERE id_po = ? FOR UPDATE`,
            [idPo]
        );
        const po = rowPo[0];

        if (!po) {
            await connection.rollback();
            return res.status(400).json({ message: "Pre order tidak ditemukan." });
        }

        const [rowSelesai] = await connection.query<RowDataPacket[]>(
            `SELECT COUNT(*) AS jumlah FROM pre_order_pesanan WHERE id_po = ? AND status = 'selesai'`,
            [idPo]
        );
        if (Number(rowSelesai[0]?.jumlah) > 0) {
            await connection.rollback();
            return res.status(400).json({
                message: `Pre order ${po.no_po} sudah punya ${rowSelesai[0].jumlah} pesanan yang masuk penjualan, tidak bisa dihapus. Gunakan Tutup/Batalkan PO.`
            });
        }

        await connection.query(
            `DELETE d FROM pre_order_pesanan_detail d
            JOIN pre_order_pesanan p ON p.id_pesanan = d.id_pesanan
            WHERE p.id_po = ?`,
            [idPo]
        );
        await connection.query(`DELETE FROM pre_order_pesanan WHERE id_po = ?`, [idPo]);
        await connection.query(`DELETE FROM pre_order_item WHERE id_po = ?`, [idPo]);
        await connection.query(`DELETE FROM pre_order WHERE id_po = ?`, [idPo]);

        await connection.commit();
        res.status(200).json({ message: `Pre order ${po.no_po} berhasil dihapus.` });
    } catch (error) {
        await connection?.rollback();
        console.error(error);
        res.status(400).json({ message: 'Terjadi kesalahan pada server' });
    } finally {
        if (lockDidapat) await lepasLock(connection);
        connection?.release();
    }
}
