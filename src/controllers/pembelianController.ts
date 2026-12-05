import { Request, Response } from "express";
import connKopsas from "../config/db/kopsas";
import { RowDataPacket } from "mysql2";
import { PoolConnection } from "mysql2/promise";
import moment from "moment-timezone";
import { cekBatasUbah, cekIzin } from "./pengaturanController";
import { Pembelian, PembelianDetail } from "../interfaces/pembelian";

interface MaxCodeRow extends RowDataPacket {
    maxCode: number | null;
}
// pakai koneksi transaksi + named lock pemanggil agar nomor tidak dobel saat simpan bersamaan
const generateIdTransaction = async (connection: PoolConnection) => {
    const [rows] = await connection.query<MaxCodeRow[]>(
        `SELECT MAX(CAST(LEFT(id_transaksi, 4) AS UNSIGNED)) AS maxCode FROM pembelian`
    );

    let nextCode = 1;
    if (rows.length > 0 && rows[0].maxCode) {
        nextCode = rows[0].maxCode + 1;
    }

    const code = nextCode.toString().padStart(4, '0');
    const date = moment().tz("Asia/Jakarta").format('MM');
    const year = moment().tz("Asia/Jakarta").format('YY');

    return `${code}/BL/KOPSA/${date}/${year}`;
}

export const inputPembelianController = async (req: Request, res: Response) => {
    const { dataPembelian, dataSupplier, total, metode, startDate, userBuat } = req.body;

    const connection = await connKopsas.getConnection();
    let lockDidapat = false;

    try {
        // antrekan input pembelian satu per satu: nomor transaksi & cek dobel tidak saling mendahului
        const [rowLock] = await connection.query<RowDataPacket[]>(
            `SELECT GET_LOCK('kopsa_input_pembelian', 10) AS dapat`
        );
        lockDidapat = Number(rowLock[0]?.dapat) === 1;
        if (!lockDidapat) {
            return res.status(503).json({ message: "Server sedang sibuk, pembelian belum tersimpan. Silakan tekan Simpan lagi." });
        }

        await connection.beginTransaction();

        // pembelian yang sama (kirim ulang karena koneksi putus / tombol ditekan lagi) tidak disimpan dua kali.
        // tanggal = waktu dari form (sampai detik, dibuat saat form dikosongkan), jadi kirim ulang selalu sama.
        const [rowSudahAda] = await connection.query<RowDataPacket[]>(
            `SELECT id_transaksi FROM pembelian
            WHERE kd_supplier = ? AND tanggal = ? AND total = ?
            LIMIT 1`,
            [dataSupplier?.kodeSupplier, startDate, total]
        );
        if (rowSudahAda.length > 0) {
            await connection.rollback();
            return res.status(200).json({ message: `Pembelian sudah tersimpan (No. ${rowSudahAda[0].id_transaksi})` });
        }

        if (!dataPembelian || dataPembelian.length === 0) {
            await connection.rollback();
            return res.status(400).json({ message: "Item belum dipilih" });
        }

        const idTransaction = await generateIdTransaction(connection);
        await connection.query<RowDataPacket[]>(
            `INSERT INTO pembelian 
            (id_transaksi, tanggal, kd_supplier, nama_supplier, total, user_buat, metode)
            VALUES (?, ?, ?, ?, ?, ?, ?)`,
            [idTransaction, startDate, dataSupplier.kodeSupplier, dataSupplier.namaSupplier, total, userBuat, metode]
        )

        for (let i = 0; i < dataPembelian.length; i++) {
            const item = dataPembelian[i];
            await connection.query(
                `INSERT INTO pembelian_detail
                (id_transaksi, no, kd_item, nama_item, jenis, jumlah, satuan, harga, expired_date)
                VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`,
                [idTransaction, i + 1, item.kodeItem, item.namaItem,
                item.jenis, item.jumlah, item.satuan, item.harga, item.expiredDate]
            );

            await connection.query(
                `UPDATE items SET stok = stok + ? WHERE kode = ?`,
                [item.jumlah, item.kodeItem]
            );
        }

        await connection.commit();
        res.status(200).json({ message: `Transaksi berhasil disimpan (No. ${idTransaction})` });
    } catch (error) {
        await connection.rollback();
        console.error(error);
        res.status(400).json({ message: 'Terjadi kesalahan pada server' });
    } finally {
        if (lockDidapat) {
            await connection.query(`SELECT RELEASE_LOCK('kopsa_input_pembelian')`).catch(() => {});
        }
        connection.release();
    }
}

export const updatePembelianController = async (req: Request, res: Response) => {
    const { idTransaksi, dataPembelian, dataSupplier, total, metode, startDate, userBuat, role } = req.body;

    const pesanIzin = await cekIzin(role, "pembelian.edit");
    if (pesanIzin) return res.status(403).json({ message: pesanIzin });

    const pesanBatas = await cekBatasUbah("pembelian", idTransaksi, role, startDate);
    if (pesanBatas) return res.status(403).json({ message: pesanBatas });

    const connection = await connKopsas.getConnection();

    try {
        await connection.beginTransaction();

        if (dataPembelian.length === 0) {
            await connection.rollback();
            return res.status(400).json({ message: "Item belum dipilih" });
        }

        const [oldDetails] = await connection.query<RowDataPacket[]>(
            `SELECT kd_item, jumlah FROM pembelian_detail WHERE id_transaksi = ? FOR UPDATE`,
            [idTransaksi]
        );

        for (const detail of oldDetails) {
            await connection.query(
                `UPDATE items SET stok = stok - ? WHERE kode = ?`,
                [detail.jumlah, detail.kd_item]
            );
        }

        await connection.query<RowDataPacket[]>(
            `UPDATE pembelian 
            SET tanggal = ?, kd_supplier = ?, nama_supplier = ?, total = ?, user_ubah = ?, metode = ? 
            WHERE id_transaksi = ?`,
            [startDate, dataSupplier.kodeSupplier, dataSupplier.namaSupplier, total, userBuat,
            metode, idTransaksi]
        )

        await connection.query<RowDataPacket[]>(
            `DELETE FROM pembelian_detail WHERE id_transaksi = ?`,
            [idTransaksi]
        )

        for (let i = 0; i < dataPembelian.length; i++) {
            const item = dataPembelian[i];
            await connection.query(
                `INSERT INTO pembelian_detail
                (id_transaksi, no, kd_item, nama_item, jenis, jumlah, satuan, harga, expired_date)
                VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`,
                [idTransaksi, i + 1, item.kodeItem, item.namaItem,
                item.jenis, item.jumlah, item.satuan, item.harga, item.expiredDate]
            );

            await connection.query(
                `UPDATE items SET stok = stok + ? WHERE kode = ?`,
                [item.jumlah, item.kodeItem]
            );
        }

        await connection.commit();
        res.status(200).json({ message: 'Transaksi berhasil disimpan' });
    } catch (error) {
        await connection.rollback();
        console.error(error);
        res.status(400).json({ message: 'Terjadi kesalahan pada server' });
    } finally {
        connection.release();
    }
}

export const getPembelianController = async (req: Request, res: Response) => {

    try {
        const { tglDari, tglSampai } = req.body ?? {};
        const formatTanggal = /^\d{4}-\d{2}-\d{2}$/;

        const now = new Date();
        const hariIni = new Date(now.getTime() + 7 * 60 * 60 * 1000).toISOString().slice(0, 10);
        const awalBulan = `${hariIni.slice(0, 8)}01`;

        const dari = formatTanggal.test(tglDari) ? tglDari : awalBulan;
        const sampai = formatTanggal.test(tglSampai) ? tglSampai : hariIni;

        const [rows] = await connKopsas.query<RowDataPacket[]>(
            `SELECT * FROM pembelian
             WHERE tanggal >= ? AND tanggal < DATE_ADD(?, INTERVAL 1 DAY)
             ORDER BY id_transaksi DESC`,
            [dari, sampai]
        );
        const pembelian = rows as Pembelian[];

        const dataPembelian = pembelian.map(item => {
            return {
                idTransaksi: item.id_transaksi,
                tanggal: item.tanggal,
                kdSupplier: item.kd_supplier,
                namaSupplier: item.nama_supplier,
                total: item.total,
                userBuat: item.user_buat,
                userUbah: item.user_ubah,
                metode: item.metode
            }
        });

        res.status(200).json(dataPembelian);
    } catch (error) {
        res.status(400).json({ message: 'Terjadi kesalahan pada server' })
    }
}

export const getPembelianDetailController = async (req: Request, res: Response) => {
    const { idTransaksi } = req.body;

    try {
        const [rows] = await connKopsas.query<RowDataPacket[]>(
            `SELECT pembelian_detail.id_transaksi, items.barcode, pembelian_detail.kd_item, pembelian_detail.nama_item, 
                pembelian_detail.jenis, pembelian_detail.jumlah, pembelian_detail.satuan, pembelian_detail.harga,
                pembelian_detail.expired_date
            FROM pembelian_detail 
            INNER JOIN items ON items.kode = pembelian_detail.kd_item 
            WHERE id_transaksi = ? 
            ORDER BY pembelian_detail.no IS NULL, CAST(pembelian_detail.no AS UNSIGNED), pembelian_detail.nama_item`,
            [idTransaksi]
        );
        const PembelianDetail = rows as PembelianDetail[];

        const dataPembelianDetail = PembelianDetail.map(item => {
            return {
                barcode: item.barcode,
                kodeItem: item.kd_item,
                namaItem: item.nama_item,
                jenis: item.jenis,
                jumlah: item.jumlah,
                satuan: item.satuan,
                harga: item.harga,
                expiredDate: item.expired_date
            }
        });

        res.status(200).json(dataPembelianDetail);
    } catch (error) {
        res.status(400).json({ message: 'Terjadi kesalahan pada server' })
    }
}

export const deletePembelianController = async (req: Request, res: Response) => {
    const { idTransaksi, role } = req.body;

    const pesanIzin = await cekIzin(role, "pembelian.hapus");
    if (pesanIzin) return res.status(403).json({ message: pesanIzin });

    const pesanBatas = await cekBatasUbah("pembelian", idTransaksi, role);
    if (pesanBatas) return res.status(403).json({ message: pesanBatas });

    const connection = await connKopsas.getConnection();

    try {
        await connection.beginTransaction();

        const [oldDetails] = await connection.query<RowDataPacket[]>(
            `SELECT kd_item, jumlah FROM pembelian_detail WHERE id_transaksi = ? FOR UPDATE`,
            [idTransaksi]
        );

        for (const detail of oldDetails) {
            const [items] = await connection.query<RowDataPacket[]>(
                `SELECT nama, stok FROM items WHERE kode = ? FOR UPDATE`,
                [detail.kd_item]
            );

            const currentItem = items[0];

            // Cek jika barang ada dan apakah stok mencukupi
            if (!currentItem || (currentItem.stok - detail.jumlah < 0)) {
                await connection.rollback();
                return res.status(200).json({
                    message: `Transaksi tidak dapat dihapus! Stok "${currentItem?.nama || detail.kd_item}" tidak mencukupi.`
                });
            }
        }

        for (const detail of oldDetails) {
            await connection.query(
                `UPDATE items SET stok = stok - ? WHERE kode = ?`,
                [detail.jumlah, detail.kd_item]
            );
        }

        await connection.query(
            `DELETE FROM pembelian_detail WHERE id_transaksi = ?`, [idTransaksi]
        );

        await connection.query(
            `DELETE FROM pembelian WHERE id_transaksi = ?`, [idTransaksi]
        );

        await connection.commit();
        return res.status(200).json({ message: 'Data berhasil dihapus' });

    } catch (error) {
        await connection.rollback();
        console.error("Error pada deletePembelianController:", error);
        return res.status(500).json({ message: 'Terjadi kesalahan pada server' });
    } finally {
        connection.release();
    }
}

export const deletePembelianDetailController = async (req: Request, res: Response) => {
    const { idTransaksi, kdItem, total } = req.body;

    const connection = await connKopsas.getConnection();

    try {
        await connection.beginTransaction();

        const [rows] = await connection.query<RowDataPacket[]>(
            `SELECT jumlah FROM pembelian_detail WHERE id_transaksi = ? AND kd_item = ? FOR UPDATE`,
            [idTransaksi, kdItem]
        );
        const detail = rows[0];

        if (!detail) {
            await connection.rollback();
            return res.status(400).json({ message: 'Detail transaksi tidak ditemukan' });
        }

        const [itemRows] = await connection.query<RowDataPacket[]>(
            `SELECT nama, stok FROM items WHERE kode = ? FOR UPDATE`,
            [kdItem]
        );
        const currentItem = itemRows[0];

        if (!currentItem || (currentItem.stok - detail.jumlah < 0)) {
            await connection.rollback();
            return res.status(200).json({
                message: `Detail tidak dapat dihapus! Stok "${currentItem?.nama || kdItem}" tidak mencukupi.`
            });
        }

        await connection.query<RowDataPacket[]>(
            `UPDATE pembelian 
            SET total = total - ? 
            WHERE id_transaksi = ?`,
            [total, idTransaksi]
        );

        await connection.query<RowDataPacket[]>(
            `DELETE FROM pembelian_detail WHERE id_transaksi = ? AND kd_item = ?`, [idTransaksi, kdItem]
        );

        await connection.query<RowDataPacket[]>(
            `UPDATE items SET stok = stok - ? WHERE kode = ?`,
            [detail.jumlah, kdItem]
        );

        await connection.commit();
        res.status(200).json({ message: 'Data berhasil dihapus' });
    } catch (error) {
        await connection.rollback();
        res.status(400).json({ message: 'Terjadi kesalahan pada server' });
    } finally {
        connection.release();
    }
}

export const inputHargaItem = async (req: Request, res: Response) => {
    const { kdItem, hargaBeli, hargaJual } = req.body;
    const date = moment().tz("Asia/Jakarta").format("YYYY-MM-DD HH:mm:ss");

    try {
        if (!kdItem) return res.status(400).json({ message: "Kode item tidak terdeteksi" });

        if (
            !hargaBeli || !hargaJual
        ) {
            return res.status(400).json({ message: 'Semua field wajib diisi!' });
        }

        await connKopsas.query<RowDataPacket[]>(
            `INSERT INTO harga_item 
            (kd_item, tanggal, harga_beli, harga_jual)
            VALUES (?, ?, ?, ?)`,
            [kdItem, date, hargaBeli, hargaJual]
        )

        res.status(200).json({ message: 'Harga berhasil diupdate' });
    } catch (error) {
        res.status(400).json({ message: 'Terjadi kesalahan pada server' });
    }
}

export const getHargaItem = async (req: Request, res: Response) => {
    const { kdItem } = req.body;

    try {
        const [rows] = await connKopsas.query<RowDataPacket[]>(
            `SELECT hi.kd_item AS kdItem, hi.tanggal, hi.harga_beli AS hargaBeli,
                hi.harga_jual AS hargaJual
            FROM harga_item hi
            WHERE hi.kd_item = ? 
            ORDER BY hi.tanggal DESC`,
            [kdItem]
        );

        res.status(200).json(rows);
    } catch (error) {
        res.status(400).json({ message: 'Terjadi kesalahan pada server' });
    }
}