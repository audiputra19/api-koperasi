import { Request, Response } from "express";
import connKopsas from "../config/db/kopsas";
import { ResultSetHeader, RowDataPacket } from "mysql2";
import { PoolConnection } from "mysql2/promise";
import moment from "moment-timezone";
import { Kasir, KasirDetail } from "../interfaces/kasir";
import { syncStokDariKartuStok } from "./itemController";

interface MaxCodeRow extends RowDataPacket {
    maxCode: number | null;
}
// pakai koneksi transaksi yang sama (bukan pool) agar tidak berebut koneksi & tidak dobel nomor
const generateIdTransaction = async (connection: PoolConnection) => {
    const [rows] = await connection.query<MaxCodeRow[]>(
        `SELECT MAX(CAST(LEFT(id_transaksi, 4) AS UNSIGNED)) AS maxCode FROM kasir`
    );

    let nextCode = 1;
    if (rows.length > 0 && rows[0].maxCode) {
        nextCode = rows[0].maxCode + 1;
    }

    const code = nextCode.toString().padStart(4, '0');
    const date = moment().tz("Asia/Jakarta").format("MM");
    const year = moment().tz("Asia/Jakarta").format("YY");

    return `${code}/KSR/KOPSA/${date}/${year}`;
}

// tabel order belanja (marketplace) dibuat otomatis kalau belum ada
let tabelOrderSiap: Promise<void> | null = null;
const siapkanTabelOrder = () => {
    tabelOrderSiap ??= (async () => {
        await connKopsas.query(
            `CREATE TABLE IF NOT EXISTS order_belanja (
                id_order INT NOT NULL AUTO_INCREMENT PRIMARY KEY,
                tanggal DATETIME NOT NULL,
                kd_pelanggan VARCHAR(50) NOT NULL,
                nama_pelanggan VARCHAR(255) NULL,
                sumber VARCHAR(20) NULL,
                total DOUBLE NOT NULL DEFAULT 0,
                status VARCHAR(20) NOT NULL DEFAULT 'menunggu',
                id_transaksi VARCHAR(50) NULL,
                user_proses VARCHAR(255) NULL,
                tanggal_proses DATETIME NULL,
                INDEX idx_order_status (status),
                INDEX idx_order_pelanggan (kd_pelanggan)
            ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4`
        );
        await connKopsas.query(
            `CREATE TABLE IF NOT EXISTS order_belanja_detail (
                id INT NOT NULL AUTO_INCREMENT PRIMARY KEY,
                id_order INT NOT NULL,
                kd_item VARCHAR(50) NOT NULL,
                nama_item VARCHAR(255) NULL,
                jenis VARCHAR(100) NULL,
                jumlah DOUBLE NOT NULL DEFAULT 0,
                satuan VARCHAR(50) NULL,
                harga DOUBLE NOT NULL DEFAULT 0,
                INDEX idx_order_detail (id_order)
            ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4`
        );
    })().catch((error) => {
        tabelOrderSiap = null;
        throw error;
    });
    return tabelOrderSiap;
}

export const inputKasirController = async (req: Request, res: Response) => {
    const { metode, userBuat, idOrder } = req.body;
    let { dataKasir, dataPelanggan, total, startDate } = req.body;

    if (idOrder) {
        try {
            await siapkanTabelOrder();
        } catch (error) {
            console.error(error);
            return res.status(400).json({ message: 'Terjadi kesalahan pada server, transaksi belum tersimpan' });
        }
    }

    const connection = await connKopsas.getConnection();
    let lockDidapat = false;

    try {
        // antrekan input kasir satu per satu: nomor transaksi tidak dobel & tidak saling deadlock stok
        const [rowLock] = await connection.query<RowDataPacket[]>(
            `SELECT GET_LOCK('kopsa_input_kasir', 10) AS dapat`
        );
        lockDidapat = Number(rowLock[0]?.dapat) === 1;
        if (!lockDidapat) {
            return res.status(503).json({ message: "Server sedang sibuk, transaksi belum tersimpan. Silakan tekan Simpan lagi." });
        }

        // baca data terbaru tiap query (bukan snapshot awal) agar hitung ulang stok akurat
        await connection.query(`SET TRANSACTION ISOLATION LEVEL READ COMMITTED`);
        await connection.beginTransaction();

        // acc order belanja: data transaksi diambil dari order (bukan dari request), tanggal = saat kasir acc
        if (idOrder) {
            const [rowOrder] = await connection.query<RowDataPacket[]>(
                `SELECT * FROM order_belanja WHERE id_order = ? FOR UPDATE`,
                [idOrder]
            );
            const order = rowOrder[0];

            if (!order) {
                await connection.rollback();
                return res.status(400).json({ message: "Order tidak ditemukan." });
            }
            if (order.status === 'selesai') {
                await connection.rollback();
                return res.status(200).json({ message: `Order sudah diproses (No. ${order.id_transaksi})` });
            }
            if (order.status === 'batal') {
                await connection.rollback();
                return res.status(400).json({ message: "Order sudah dibatalkan." });
            }

            const [rowDetailOrder] = await connection.query<RowDataPacket[]>(
                `SELECT kd_item, nama_item, jenis, jumlah, satuan, harga
                FROM order_belanja_detail WHERE id_order = ?`,
                [idOrder]
            );

            dataKasir = rowDetailOrder.map((item) => ({
                kodeItem: item.kd_item,
                namaItem: item.nama_item,
                jenis: item.jenis,
                jumlah: Number(item.jumlah),
                satuan: item.satuan,
                harga: Number(item.harga),
            }));
            dataPelanggan = {
                kodePelanggan: order.kd_pelanggan,
                namaPelanggan: order.nama_pelanggan,
                sumberPelanggan: order.sumber,
            };
            total = Number(order.total);
            startDate = moment().tz("Asia/Jakarta").format("YYYY-MM-DD HH:mm:ss");
        }

        // transaksi yang sama (kirim ulang karena koneksi lambat / tombol ditekan lagi) tidak disimpan dua kali
        const [rowSudahAda] = await connection.query<RowDataPacket[]>(
            `SELECT id_transaksi FROM kasir
            WHERE kd_pelanggan = ? AND tanggal = ? AND total = ?
            LIMIT 1`,
            [dataPelanggan?.kodePelanggan, startDate, total]
        );
        if (rowSudahAda.length > 0) {
            await connection.rollback();
            return res.status(200).json({ message: `Transaksi sudah tersimpan (No. ${rowSudahAda[0].id_transaksi})` });
        }

        if (!dataKasir || dataKasir.length === 0) {
            await connection.rollback();
            return res.status(200).json({ message: "Item belum dipilih" });
        }

        const tabelPelanggan = dataPelanggan?.sumberPelanggan === 'umum' ? 'pelanggan_umum' : 'pelanggan';

        const [rowPelanggan] = await connection.query(
            `SELECT limit_belanja AS limitBelanja, kredit
            FROM ${tabelPelanggan}
            WHERE kode = ?`,
            [dataPelanggan.kodePelanggan]
        );

        const pelanggan = (rowPelanggan as { limitBelanja: number, kredit: number }[])[0];
        const limitBelanja = Number(pelanggan?.limitBelanja ?? 0);
        const kredit = Number(pelanggan?.kredit ?? 0);

        if (metode === 2 && kredit === 0) {
            await connection.rollback();
            return res.status(400).json({ message: "Pelanggan tidak dapat melakukan pembayaran kredit" });
        }

        // periode limit belanja: tanggal 21 s/d tanggal 20 bulan berikutnya
        const hariIni = moment().tz("Asia/Jakarta");
        const awalPeriode = (hariIni.date() >= 21 ? hariIni.clone() : hariIni.clone().subtract(1, "month")).date(21).startOf("day");
        const startOfMonth = awalPeriode.format("YYYY-MM-DD HH:mm:ss");
        const endOfMonth = awalPeriode.clone().add(1, "month").date(20).endOf("day").format("YYYY-MM-DD HH:mm:ss");

        const [rowJumlahBelanjaBulanan] = await connection.query(
            `SELECT SUM(kasir.total) AS total
            FROM kasir
            WHERE kasir.kd_pelanggan = ?
            AND kasir.tanggal BETWEEN ? AND ?`,
            [dataPelanggan.kodePelanggan, startOfMonth, endOfMonth]
        );
        const jmlBelanja = (rowJumlahBelanjaBulanan as { total: number }[])[0];
        const totalBelanja = Number(jmlBelanja.total ?? 0) + Number(total ?? 0);

        if (limitBelanja > 0 && totalBelanja > limitBelanja) {
            await connection.rollback();
            return res.status(400).json({ message: "Pelanggan sudah melebihi limit belanja" });
        }

        // jumlah per item (digabung kalau ada kode yang sama), lalu cek stok semua item dalam 1 query
        const jumlahPerItem = new Map<string, number>();
        for (const item of dataKasir) {
            const kode = String(item.kodeItem);
            jumlahPerItem.set(kode, (jumlahPerItem.get(kode) ?? 0) + Number(item.jumlah));
        }
        const daftarKode = [...jumlahPerItem.keys()];

        // stok item di keranjang disesuaikan dulu dengan kartu stok (SON + pembelian - penjualan),
        // supaya cek stok di bawah memakai stok yang sebenarnya
        await syncStokDariKartuStok(connection, daftarKode);

        const [rowsItem] = await connection.query<RowDataPacket[]>(
            `SELECT kode, nama, stok FROM items WHERE kode IN (?) ORDER BY kode FOR UPDATE`,
            [daftarKode]
        );
        const itemDb = new Map(rowsItem.map((row) => [String(row.kode), row]));

        for (const kode of daftarKode) {
            const dbItem = itemDb.get(kode);

            if (!dbItem) {
                await connection.rollback();
                return res.status(400).json({
                    message: `Item dengan kode ${kode} tidak ditemukan.`
                });
            }

            if (dbItem.stok < (jumlahPerItem.get(kode) ?? 0)) {
                await connection.rollback();
                return res.status(400).json({
                    message: `Stok "${dbItem.nama}" tidak mencukupi!`
                });
            }
        }

        const idTransaction = await generateIdTransaction(connection);

        await connection.query<RowDataPacket[]>(
            `INSERT INTO kasir
            (id_transaksi, tanggal, kd_pelanggan, nama_pelanggan, total, user_buat, metode)
            VALUES (?, ?, ?, ?, ?, ?, ?)`,
            [idTransaction, startDate, dataPelanggan.kodePelanggan, dataPelanggan.namaPelanggan, total, userBuat, metode]
        )

        await connection.query(
            `INSERT INTO kasir_detail
            (id_transaksi, kd_item, nama_item, jenis, jumlah, satuan, harga)
            VALUES ?`,
            [dataKasir.map((item: any) => [idTransaction, item.kodeItem, item.namaItem, item.jenis, item.jumlah, item.satuan, item.harga])]
        )

        await connection.query(
            `UPDATE items SET stok = stok - CASE kode ${daftarKode.map(() => 'WHEN ? THEN ?').join(' ')} END
            WHERE kode IN (?)`,
            [...daftarKode.flatMap((kode) => [kode, jumlahPerItem.get(kode)]), daftarKode]
        )

        if (idOrder) {
            await connection.query(
                `UPDATE order_belanja
                SET status = 'selesai', id_transaksi = ?, user_proses = ?, tanggal_proses = ?
                WHERE id_order = ?`,
                [idTransaction, userBuat, startDate, idOrder]
            );
        }

        await connection.commit();
        res.status(200).json({ message: `Transaksi berhasil disimpan (No. ${idTransaction})` });
    } catch (error) {
        await connection.rollback();
        console.error(error);
        res.status(400).json({ message: 'Terjadi kesalahan pada server, transaksi belum tersimpan' });
    } finally {
        if (lockDidapat) {
            await connection.query(`SELECT RELEASE_LOCK('kopsa_input_kasir')`).catch(() => {});
        }
        connection.release();
    }
}

export const updateKasirController = async (req: Request, res: Response) => {
    const { idTransaksi, dataKasir, dataPelanggan, total, metode, startDate, userBuat } = req.body;

    const connection = await connKopsas.getConnection();
    let lockDidapat = false;

    try {
        const [rowLock] = await connection.query<RowDataPacket[]>(
            `SELECT GET_LOCK('kopsa_input_kasir', 10) AS dapat`
        );
        lockDidapat = Number(rowLock[0]?.dapat) === 1;
        if (!lockDidapat) {
            return res.status(503).json({ message: "Server sedang sibuk, perubahan belum tersimpan. Silakan tekan Simpan lagi." });
        }

        // baca data terbaru tiap query (bukan snapshot awal) agar hitung ulang stok akurat
        await connection.query(`SET TRANSACTION ISOLATION LEVEL READ COMMITTED`);
        await connection.beginTransaction();

        if (dataKasir.length === 0) {
            await connection.rollback();
            return res.status(400).json({ message: "Item belum dipilih" });
        }

        const tabelPelanggan = dataPelanggan?.sumberPelanggan === 'umum' ? 'pelanggan_umum' : 'pelanggan';

        const [rowPelanggan] = await connection.query(
            `SELECT limit_belanja AS limitBelanja, kredit
            FROM ${tabelPelanggan}
            WHERE kode = ?`,
            [dataPelanggan.kodePelanggan]
        );

        const pelanggan = (rowPelanggan as { limitBelanja: number, kredit: number }[])[0];
        const limitBelanja = Number(pelanggan?.limitBelanja ?? 0);
        const kredit = Number(pelanggan?.kredit ?? 0);

        if (metode === 2 && kredit === 0) {
            await connection.rollback();
            return res.status(400).json({ message: "Pelanggan tidak dapat melakukan pembayaran kredit" });
        }

        // periode limit belanja: tanggal 21 s/d tanggal 20 bulan berikutnya
        const hariIni = moment().tz("Asia/Jakarta");
        const awalPeriode = (hariIni.date() >= 21 ? hariIni.clone() : hariIni.clone().subtract(1, "month")).date(21).startOf("day");
        const startOfMonth = awalPeriode.format("YYYY-MM-DD HH:mm:ss");
        const endOfMonth = awalPeriode.clone().add(1, "month").date(20).endOf("day").format("YYYY-MM-DD HH:mm:ss");

        const [rowJumlahBelanjaBulanan] = await connection.query(
            `SELECT SUM(kasir.total) AS total
            FROM kasir
            WHERE kasir.kd_pelanggan = ?
            AND kasir.tanggal BETWEEN ? AND ?
            AND kasir.id_transaksi != ?`,
            [dataPelanggan.kodePelanggan, startOfMonth, endOfMonth, idTransaksi]
        );
        const jmlBelanja = (rowJumlahBelanjaBulanan as { total: number }[])[0];
        const totalBelanja = Number(jmlBelanja.total ?? 0) + Number(total ?? 0);

        if (limitBelanja > 0 && totalBelanja > limitBelanja) {
            await connection.rollback();
            return res.status(400).json({ message: "Pelanggan sudah melebihi limit belanja" });
        }

        const [oldDetails] = await connection.query<RowDataPacket[]>(
            `SELECT kd_item, nama_item, jumlah FROM kasir_detail WHERE id_transaksi = ? FOR UPDATE`,
            [idTransaksi]
        );

        // Edit boleh menambah item/jumlah selama stok pada jam transaksi memang cukup.
        // Penjualan tercatat di jam transaksi (bukan jam edit), jadi kalau barangnya baru masuk dari
        // pembelian sesudah jam itu, kartu stok jadi minus -> tolak, kasir harus buat transaksi baru.
        const jumlahAwal = new Map<string, number>();
        for (const oldItem of oldDetails) {
            const kode = String(oldItem.kd_item);
            jumlahAwal.set(kode, (jumlahAwal.get(kode) ?? 0) + Number(oldItem.jumlah));
        }
        const jumlahBaru = new Map<string, { nama: string; jumlah: number }>();
        for (const item of dataKasir) {
            const kode = String(item.kodeItem);
            const lama = jumlahBaru.get(kode);
            jumlahBaru.set(kode, { nama: item.namaItem, jumlah: (lama?.jumlah ?? 0) + Number(item.jumlah) });
        }
        const waktuTransaksi = moment.tz(startDate, "Asia/Jakarta").valueOf();

        for (const [kode, baru] of jumlahBaru) {
            if (baru.jumlah <= (jumlahAwal.get(kode) ?? 0)) continue;   // dikurangi / tetap: aman

            // kartu stok item ini tanpa transaksi yang sedang diedit
            const [kartu] = await connection.query<RowDataPacket[]>(
                `SELECT m.tanggal, m.masuk, m.keluar, m.saldo_son
                FROM (
                    SELECT p.tanggal, pd.jumlah AS masuk, 0 AS keluar, NULL AS saldo_son, 1 AS urut
                    FROM pembelian_detail pd
                    JOIN pembelian p ON p.id_transaksi = pd.id_transaksi
                    WHERE pd.kd_item = ?
                    UNION ALL
                    SELECT k.tanggal, 0, kd.jumlah, NULL, 2
                    FROM kasir_detail kd
                    JOIN kasir k ON k.id_transaksi = kd.id_transaksi
                    WHERE kd.kd_item = ? AND k.id_transaksi <> ?
                    UNION ALL
                    SELECT s.tanggal, 0, 0, sd.stok_fisik, 3
                    FROM son_detail sd
                    JOIN son s ON s.id_son = sd.id_son
                    WHERE sd.kd_item = ?
                ) m
                ORDER BY m.tanggal, m.urut`,
                [kode, kode, idTransaksi, kode]
            );

            // stok tersedia untuk transaksi ini = saldo terkecil dari jam transaksi sampai sekarang
            // (berhenti di SON berikutnya, karena SON mereset stok sesuai hitung fisik)
            let saldo = 0;
            let tersedia: number | null = null;
            for (const row of kartu) {
                const setelahTransaksi = new Date(row.tanggal).getTime() >= waktuTransaksi;
                if (setelahTransaksi && tersedia === null) tersedia = saldo;
                if (setelahTransaksi && row.saldo_son !== null) break;

                saldo = row.saldo_son !== null
                    ? Number(row.saldo_son)
                    : saldo + Number(row.masuk) - Number(row.keluar);

                if (tersedia !== null) tersedia = Math.min(tersedia, saldo);
            }
            if (tersedia === null) tersedia = saldo;

            if (baru.jumlah > tersedia) {
                await connection.rollback();
                return res.status(400).json({
                    message: `"${baru.nama}" di transaksi ini maksimal ${Math.max(tersedia, 0)} (stok pada jam transaksi). ` +
                        `Stoknya baru ada dari pembelian setelah jam itu, silakan buat transaksi penjualan baru.`
                });
            }
        }

        await connection.query<RowDataPacket[]>(
            `UPDATE kasir 
            SET tanggal = ?, kd_pelanggan = ?, nama_pelanggan = ?, total = ?, user_ubah = ?, metode = ? 
            WHERE id_transaksi = ?`,
            [startDate, dataPelanggan.kodePelanggan, dataPelanggan.namaPelanggan, total, userBuat,
            metode, idTransaksi]
        );

        // selisih stok per item: + jumlah lama (dikembalikan), - jumlah baru; diupdate dalam 1 query
        const selisihStok = new Map<string, number>();
        for (const oldItem of oldDetails) {
            const kode = String(oldItem.kd_item);
            selisihStok.set(kode, (selisihStok.get(kode) ?? 0) + Number(oldItem.jumlah));
        }
        for (const item of dataKasir) {
            const kode = String(item.kodeItem);
            selisihStok.set(kode, (selisihStok.get(kode) ?? 0) - Number(item.jumlah));
        }
        const daftarKode = [...selisihStok.keys()];

        // sesuaikan stok item terkait dengan kartu stok sebelum diubah
        await syncStokDariKartuStok(connection, daftarKode);

        await connection.query<RowDataPacket[]>(
            `DELETE FROM kasir_detail WHERE id_transaksi = ?`,
            [idTransaksi]
        );

        await connection.query(
            `INSERT INTO kasir_detail
            (id_transaksi, kd_item, nama_item, jenis, jumlah, satuan, harga)
            VALUES ?`,
            [dataKasir.map((item: any) => [idTransaksi, item.kodeItem, item.namaItem, item.jenis, item.jumlah, item.satuan, item.harga])]
        )

        await connection.query(
            `UPDATE items SET stok = stok + CASE kode ${daftarKode.map(() => 'WHEN ? THEN ?').join(' ')} END
            WHERE kode IN (?)`,
            [...daftarKode.flatMap((kode) => [kode, selisihStok.get(kode)]), daftarKode]
        )

        await connection.commit();
        res.status(200).json({ message: 'Transaksi berhasil disimpan' });
    } catch (error) {
        await connection.rollback();
        console.error(error);
        res.status(400).json({ message: 'Terjadi kesalahan pada server, perubahan belum tersimpan' });
    } finally {
        if (lockDidapat) {
            await connection.query(`SELECT RELEASE_LOCK('kopsa_input_kasir')`).catch(() => {});
        }
        connection.release();
    }
}

export const getKasirController = async (req: Request, res: Response) => {

    try {
        const { tglDari, tglSampai } = req.body ?? {};
        const formatTanggal = /^\d{4}-\d{2}-\d{2}$/;

        const now = new Date();
        const hariIni = new Date(now.getTime() + 7 * 60 * 60 * 1000).toISOString().slice(0, 10);
        const awalBulan = `${hariIni.slice(0, 8)}01`;

        const dari = formatTanggal.test(tglDari) ? tglDari : awalBulan;
        const sampai = formatTanggal.test(tglSampai) ? tglSampai : hariIni;

        const [rows] = await connKopsas.query<RowDataPacket[]>(
            `SELECT * FROM kasir
             WHERE tanggal >= ? AND tanggal < DATE_ADD(?, INTERVAL 1 DAY)
             ORDER BY id_transaksi DESC`,
            [dari, sampai]
        );
        const kasir = rows as Kasir[];

        const dataKasir = kasir.map(item => {
            return {
                idTransaksi: item.id_transaksi,
                tanggal: item.tanggal,
                kdPelanggan: item.kd_pelanggan,
                namaPelanggan: item.nama_pelanggan,
                total: item.total,
                userBuat: item.user_buat,
                userUbah: item.user_ubah,
                metode: item.metode,
                sumber: item.sumber,
            }
        });

        res.status(200).json(dataKasir);
    } catch (error) {
        res.status(400).json({ message: 'Terjadi kesalahan pada server' })
    }
}

export const getKasirDetailController = async (req: Request, res: Response) => {
    const { idTransaksi } = req.body;

    try {
        const [rows] = await connKopsas.query<RowDataPacket[]>(
            `SELECT 
                kasir_detail.id_transaksi, items.barcode, kasir_detail.kd_item, kasir_detail.nama_item, 
				kasir_detail.jenis, kasir_detail.jumlah, kasir_detail.satuan,
                (
                    SELECT harga_item.harga_beli
                    FROM harga_item
                    WHERE harga_item.kd_item = kasir_detail.kd_item
                      AND harga_item.tanggal <= kasir.tanggal
                    ORDER BY harga_item.tanggal DESC
                    LIMIT 1
                ) AS harga_beli,
                (
                    SELECT harga_item.harga_jual
                    FROM harga_item
                    WHERE harga_item.kd_item = kasir_detail.kd_item
                      AND harga_item.tanggal <= kasir.tanggal
                    ORDER BY harga_item.tanggal DESC
                    LIMIT 1
                ) AS harga
            FROM kasir_detail
            JOIN kasir ON kasir.id_transaksi = kasir_detail.id_transaksi
            INNER JOIN items ON items.kode = kasir_detail.kd_item
            WHERE kasir.id_transaksi = ? 
            ORDER BY kasir_detail.nama_item`,
            [idTransaksi]
        );
        const kasirDetail = rows as KasirDetail[];

        const dataKasirDetail = kasirDetail.map(item => {
            return {
                idTransaksi: item.id_transaksi,
                kodeItem: item.kd_item,
                namaItem: item.nama_item,
                jenis: item.jenis,
                jumlah: item.jumlah,
                satuan: item.satuan,
                harga: item.harga,
                harga_beli: item.harga_beli,
            }
        });

        res.status(200).json(dataKasirDetail);
    } catch (error) {
        res.status(400).json({ message: 'Terjadi kesalahan pada server' });
    }
}

export const deleteKasirController = async (req: Request, res: Response) => {
    const { idTransaksi } = req.body;

    const connection = await connKopsas.getConnection();

    try {
        await connection.beginTransaction();

        const [oldDetails] = await connection.query<RowDataPacket[]>(
            `SELECT kd_item, jumlah FROM kasir_detail WHERE id_transaksi = ? FOR UPDATE`,
            [idTransaksi]
        );

        for (const detail of oldDetails) {
            await connection.query(
                `UPDATE items SET stok = stok + ? WHERE kode = ?`,
                [detail.jumlah, detail.kd_item]
            );
        }

        await connection.query<RowDataPacket[]>(
            `DELETE FROM kasir WHERE id_transaksi = ?`, [idTransaksi]
        );

        await connection.query<RowDataPacket[]>(
            `DELETE FROM kasir_detail WHERE id_transaksi = ?`, [idTransaksi]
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

export const deleteKasirDetailController = async (req: Request, res: Response) => {
    const { idTransaksi, kdItem, total } = req.body;

    const connection = await connKopsas.getConnection();

    try {
        await connection.beginTransaction();

        const [rows] = await connection.query<RowDataPacket[]>(
            `SELECT jumlah FROM kasir_detail WHERE id_transaksi = ? AND kd_item = ? FOR UPDATE`,
            [idTransaksi, kdItem]
        );
        const detail = rows[0];

        if (!detail) {
            await connection.rollback();
            return res.status(400).json({ message: 'Detail transaksi tidak ditemukan' });
        }

        await connection.query<RowDataPacket[]>(
            `UPDATE kasir 
            SET total = total - ? 
            WHERE id_transaksi = ?`,
            [total, idTransaksi]
        );

        await connection.query<RowDataPacket[]>(
            `DELETE FROM kasir_detail WHERE id_transaksi = ? AND kd_item = ?`, [idTransaksi, kdItem]
        );

        await connection.query<RowDataPacket[]>(
            `UPDATE items SET stok = stok + ? WHERE kode = ?`,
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

// order belanja dari marketplace: belum jadi penjualan & belum mengurangi stok sampai kasir acc (lewat /input-kasir + idOrder)
export const inputOrderController = async (req: Request, res: Response) => {
    const { dataKasir, dataPelanggan, total } = req.body;

    if (!dataPelanggan?.kodePelanggan || !Array.isArray(dataKasir) || dataKasir.length === 0) {
        return res.status(400).json({ message: "Keranjang masih kosong." });
    }

    let connection: PoolConnection | null = null;

    try {
        await siapkanTabelOrder();
        connection = await connKopsas.getConnection();
        await connection.beginTransaction();

        // order yang sama (tombol ditekan lagi / kirim ulang) dalam 1 menit terakhir tidak disimpan dua kali
        const [rowSudahAda] = await connection.query<RowDataPacket[]>(
            `SELECT id_order FROM order_belanja
            WHERE kd_pelanggan = ? AND status = 'menunggu' AND total = ? AND tanggal >= ?
            LIMIT 1`,
            [dataPelanggan.kodePelanggan, total, moment().tz("Asia/Jakarta").subtract(1, "minute").format("YYYY-MM-DD HH:mm:ss")]
        );
        if (rowSudahAda.length > 0) {
            await connection.rollback();
            return res.status(200).json({ message: "Order sudah terkirim", idOrder: rowSudahAda[0].id_order });
        }

        const jumlahPerItem = new Map<string, number>();
        for (const item of dataKasir) {
            const kode = String(item.kodeItem);
            jumlahPerItem.set(kode, (jumlahPerItem.get(kode) ?? 0) + Number(item.jumlah));
        }
        const daftarKode = [...jumlahPerItem.keys()];

        const [rowsItem] = await connection.query<RowDataPacket[]>(
            `SELECT kode, nama, stok FROM items WHERE kode IN (?)`,
            [daftarKode]
        );
        const itemDb = new Map(rowsItem.map((row) => [String(row.kode), row]));

        for (const kode of daftarKode) {
            const dbItem = itemDb.get(kode);

            if (!dbItem) {
                await connection.rollback();
                return res.status(400).json({ message: `Item dengan kode ${kode} tidak ditemukan.` });
            }

            if (dbItem.stok < (jumlahPerItem.get(kode) ?? 0)) {
                await connection.rollback();
                return res.status(400).json({ message: `Stok "${dbItem.nama}" tidak mencukupi!` });
            }
        }

        const [hasil] = await connection.query<ResultSetHeader>(
            `INSERT INTO order_belanja
            (tanggal, kd_pelanggan, nama_pelanggan, sumber, total, status)
            VALUES (?, ?, ?, ?, ?, 'menunggu')`,
            [
                moment().tz("Asia/Jakarta").format("YYYY-MM-DD HH:mm:ss"),
                dataPelanggan.kodePelanggan,
                dataPelanggan.namaPelanggan,
                dataPelanggan.sumberPelanggan,
                total
            ]
        );
        const idOrderBaru = hasil.insertId;

        await connection.query(
            `INSERT INTO order_belanja_detail
            (id_order, kd_item, nama_item, jenis, jumlah, satuan, harga)
            VALUES ?`,
            [dataKasir.map((item: any) => [idOrderBaru, item.kodeItem, item.namaItem, item.jenis, item.jumlah, item.satuan, item.harga])]
        );

        await connection.commit();
        res.status(200).json({ message: `Order berhasil dikirim (No. Order ${idOrderBaru})`, idOrder: idOrderBaru });
    } catch (error) {
        await connection?.rollback();
        console.error(error);
        res.status(400).json({ message: 'Terjadi kesalahan pada server, order belum terkirim' });
    } finally {
        connection?.release();
    }
}

export const getOrderController = async (req: Request, res: Response) => {
    const { status, kdPelanggan, tglDari, tglSampai } = req.body;

    try {
        await siapkanTabelOrder();

        const kondisi: string[] = [];
        const params: unknown[] = [];

        if (status) {
            kondisi.push(`status = ?`);
            params.push(status);
        }
        if (kdPelanggan) {
            kondisi.push(`kd_pelanggan = ?`);
            params.push(kdPelanggan);
        }
        if (tglDari && tglSampai) {
            kondisi.push(`tanggal BETWEEN ? AND ?`);
            params.push(`${tglDari} 00:00:00`, `${tglSampai} 23:59:59`);
        }

        const [rowsOrder] = await connKopsas.query<RowDataPacket[]>(
            `SELECT * FROM order_belanja
            ${kondisi.length > 0 ? `WHERE ${kondisi.join(' AND ')}` : ''}
            ORDER BY tanggal DESC, id_order DESC`,
            params
        );

        const daftarId = rowsOrder.map((row) => row.id_order);
        let rowsDetail: RowDataPacket[] = [];
        if (daftarId.length > 0) {
            [rowsDetail] = await connKopsas.query<RowDataPacket[]>(
                `SELECT * FROM order_belanja_detail WHERE id_order IN (?) ORDER BY id`,
                [daftarId]
            );
        }

        const dataOrder = rowsOrder.map((order) => ({
            idOrder: order.id_order,
            tanggal: order.tanggal,
            kdPelanggan: order.kd_pelanggan,
            namaPelanggan: order.nama_pelanggan,
            sumber: order.sumber,
            total: Number(order.total),
            status: order.status,
            idTransaksi: order.id_transaksi,
            userProses: order.user_proses,
            tanggalProses: order.tanggal_proses,
            items: rowsDetail
                .filter((detail) => detail.id_order === order.id_order)
                .map((detail) => ({
                    kodeItem: detail.kd_item,
                    namaItem: detail.nama_item,
                    jenis: detail.jenis,
                    jumlah: Number(detail.jumlah),
                    satuan: detail.satuan,
                    harga: Number(detail.harga),
                })),
        }));

        res.status(200).json(dataOrder);
    } catch (error) {
        console.error(error);
        res.status(400).json({ message: 'Terjadi kesalahan pada server' });
    }
}

export const batalOrderController = async (req: Request, res: Response) => {
    const { idOrder, userProses } = req.body;

    try {
        await siapkanTabelOrder();

        const [hasil] = await connKopsas.query<ResultSetHeader>(
            `UPDATE order_belanja
            SET status = 'batal', user_proses = ?, tanggal_proses = ?
            WHERE id_order = ? AND status = 'menunggu'`,
            [userProses, moment().tz("Asia/Jakarta").format("YYYY-MM-DD HH:mm:ss"), idOrder]
        );

        if (hasil.affectedRows === 0) {
            const [rowOrder] = await connKopsas.query<RowDataPacket[]>(
                `SELECT status, id_transaksi FROM order_belanja WHERE id_order = ?`,
                [idOrder]
            );
            const order = rowOrder[0];

            if (!order) return res.status(400).json({ message: "Order tidak ditemukan." });
            if (order.status === 'batal') return res.status(200).json({ message: "Order sudah dibatalkan." });
            return res.status(400).json({ message: `Order sudah diproses jadi penjualan (No. ${order.id_transaksi}), tidak bisa dibatalkan.` });
        }

        res.status(200).json({ message: `Order No. ${idOrder} dibatalkan.` });
    } catch (error) {
        console.error(error);
        res.status(400).json({ message: 'Terjadi kesalahan pada server' });
    }
}
