import { Request, Response } from "express";
import connKopsas from "../config/db/kopsas";
import { RowDataPacket } from "mysql2";
import { PoolConnection } from "mysql2/promise";
import { Items } from "../interfaces/items";
import moment from "moment-timezone";
import { cekIzin } from "./pengaturanController";

interface MaxCodeRow extends RowDataPacket {
    maxCode: number | null;
}
const generateItemCode = async () => {
    const [rows] = await connKopsas.query<MaxCodeRow[]>(
        `SELECT MAX(CAST(RIGHT(kode, 4) AS UNSIGNED)) AS maxCode FROM items`
    );

    let nextCode = 1;
    if(rows.length > 0 && rows[0].maxCode) {
        nextCode = rows[0].maxCode + 1;
    }

    const code = nextCode.toString().padStart(4, '0');
    return `BG-${code}`;
}

export const inputItemController = async (req: Request, res: Response) => {
    const { kdItem, barcode, nama, /* stok, */ satuan, rak, jenis, hargaBeli, hargaJual, stokMinimal, status } = req.body;
    const date = moment().tz("Asia/Jakarta").format("YYYY-MM-DD HH:mm:ss");

    if (!nama || !satuan || !jenis) {
        return res.status(400).json({ message: 'Semua field wajib diisi!' });
    }

    if (isNaN(stokMinimal) || isNaN(status) || status === 0) {
        return res.status(400).json({ message: 'Semua field wajib diisi!' });
    }

    const barcodeFinal = typeof barcode === 'string' && barcode.trim() !== ''
        ? barcode.trim()
        : null;

    const conn = await connKopsas.getConnection();

    try {
        await conn.beginTransaction();

        if (barcodeFinal) {
            const [rowsBarcode] = await conn.query<RowDataPacket[]>(
                `SELECT kode, nama FROM items WHERE barcode = ? AND kode <> ? LIMIT 1`,
                [barcodeFinal, kdItem ?? '']
            );

            if (rowsBarcode.length > 0) {
                await conn.rollback();
                return res.status(409).json({
                    message: `Barcode sudah digunakan oleh item "${rowsBarcode[0].nama}" (${rowsBarcode[0].kode})`
                });
            }
        }

        const kode = await generateItemCode();

        const [rowsItem] = await conn.query<RowDataPacket[]>(
            `SELECT * FROM items WHERE kode = ?`,
            [kdItem]
        );

        if (rowsItem.length > 0) {
            await conn.query(
                `UPDATE items 
                SET barcode = ?, nama = ?, satuan = ?, rak = ?, jenis = ?, stok_minimal = ?, status = ?
                WHERE kode = ?`,
                [barcode, nama, satuan, rak, jenis, stokMinimal, status, kdItem]
            );

            if (hargaBeli > 0 && hargaJual > 0) {
                await conn.query(
                    `INSERT INTO harga_item (kd_item, tanggal, harga_beli, harga_jual)
                    VALUES (?, ?, ?, ?)`,
                    [kdItem, date, hargaBeli, hargaJual]
                );
            }
        } else {
            if (/* isNaN(stok) || stok < 0 || */
                isNaN(hargaBeli) || hargaBeli <= 0 ||
                isNaN(hargaJual) || hargaJual <= 0) {
                await conn.rollback();
                return res.status(400).json({ message: 'Semua field wajib diisi!' });
            }

            await conn.query(
                `INSERT INTO items (kode, barcode, nama, stok, satuan, rak, jenis, stok_minimal, status) 
                VALUES (?, ?, ?, 0, ?, ?, ?, ?, ?)`,
                [kode, barcode, nama, satuan, rak, jenis, stokMinimal, status]
            );

            if (hargaBeli > 0 && hargaJual > 0) {
                await conn.query(
                    `INSERT INTO harga_item (kd_item, tanggal, harga_beli, harga_jual)
                    VALUES (?, ?, ?, ?)`,
                    [kode, date, hargaBeli, hargaJual]
                );
            }
        }

        await conn.commit();
        res.status(200).json({ message: 'item berhasil diupdate' });
    } catch (error) {
        await conn.rollback();
        console.error("ERROR:", error);
        res.status(400).json({ message: 'terjadi kesalahan pada server' });
    } finally {
        conn.release();
    }
}

// Sesuaikan items.stok dengan kartu stok (SON terakhir + pembelian - penjualan).
// Dijalankan di dalam transaksi milik pemanggil (pakai READ COMMITTED agar membaca data terbaru). kodeItem diisi = hanya item itu yang dihitung (cepat),
// kosong = semua item.
export const syncStokDariKartuStok = async (connection: PoolConnection, kodeItem?: string[]) => {
    const filterItem = (kolom: string) => kodeItem ? `AND ${kolom} IN (?)` : '';
    const paramItem = kodeItem ? [kodeItem, kodeItem, kodeItem, kodeItem] : [];

    // kunci baris item dulu (tunggu pembelian/SON/hapus yang sedang berjalan selesai), baru baca kartu stok,
    // supaya stok dan kartu stok yang dibaca sama-sama terbaru
    const [itemRows] = await connection.query<RowDataPacket[]>(
        `SELECT kode, stok FROM items WHERE 1 = 1 ${filterItem('kode')} FOR UPDATE`,
        kodeItem ? [kodeItem] : []
    );

    const [movements] = await connection.query<RowDataPacket[]>(
        `SELECT m.kd_item, m.masuk, m.keluar, m.saldo_son
        FROM (
            SELECT pd.kd_item, p.tanggal, pd.jumlah AS masuk, 0 AS keluar,
                NULL AS saldo_son, 1 AS urut
            FROM pembelian_detail pd
            JOIN pembelian p ON p.id_transaksi = pd.id_transaksi
            WHERE 1 = 1 ${filterItem('pd.kd_item')}
            UNION ALL
            SELECT kd.kd_item, k.tanggal, 0, kd.jumlah, NULL, 2
            FROM kasir_detail kd
            JOIN kasir k ON k.id_transaksi = kd.id_transaksi
            WHERE 1 = 1 ${filterItem('kd.kd_item')}
            UNION ALL
            SELECT sd.kd_item, s.tanggal, 0, 0, sd.stok_fisik, 3
            FROM son_detail sd
            JOIN son s ON s.id_son = sd.id_son
            WHERE 1 = 1 ${filterItem('sd.kd_item')}
        ) m
        JOIN (
            SELECT sd.kd_item, MAX(s.tanggal) AS last_son
            FROM son_detail sd
            JOIN son s ON s.id_son = sd.id_son
            WHERE 1 = 1 ${filterItem('sd.kd_item')}
            GROUP BY sd.kd_item
        ) ls ON ls.kd_item = m.kd_item
        WHERE m.tanggal >= ls.last_son
        ORDER BY m.kd_item, m.tanggal, m.urut`,
        paramItem
    );

    // Hitung saldo per item; hanya item yang punya SON yang dianggap valid
    const computed = new Map<string, { saldo: number; hasSon: boolean }>();

    for (const row of movements) {
        const kode = row.kd_item as string;
        const state = computed.get(kode) ?? { saldo: 0, hasSon: false };

        if (row.saldo_son !== null) {
            state.saldo = Number(row.saldo_son);   // reset sesuai SON
            state.hasSon = true;
        } else {
            state.saldo += Number(row.masuk) - Number(row.keluar);
        }
        computed.set(kode, state);
    }

    for (const item of itemRows) {
        const state = computed.get(item.kode);
        if (!state || !state.hasSon) continue;   // tanpa SON: jangan disentuh

        const delta = state.saldo - Number(item.stok);
        if (delta !== 0) {
            // console.warn(`Koreksi stok ${item.kode}: ${item.stok} -> ${state.saldo}`);
            await connection.query(
                `UPDATE items SET stok = stok + ? WHERE kode = ?`,
                [delta, item.kode]
            );
        }
    }
};

export const getItemController = async (req: Request, res: Response) => {
    const { sync } = req.body ?? {};

    try {
        // sinkron stok semua item itu berat, jadi hanya dijalankan kalau diminta (menu Daftar Item & Input SON).
        // Input kasir menyinkronkan item di keranjang saja, saat transaksi disimpan (kasirController).
        if (sync) {
            const connection = await connKopsas.getConnection();
            let lockDidapat = false;
            try {
                // pakai antrean yang sama dengan input kasir agar tidak bentrok saat kasir menyimpan
                const [rowLock] = await connection.query<RowDataPacket[]>(
                    `SELECT GET_LOCK('kopsa_input_kasir', 10) AS dapat`
                );
                lockDidapat = Number(rowLock[0]?.dapat) === 1;
                if (lockDidapat) {
                    await connection.query(`SET TRANSACTION ISOLATION LEVEL READ COMMITTED`);
                    await connection.beginTransaction();
                    await syncStokDariKartuStok(connection);
                    await connection.commit();
                }
            } catch (syncError) {
                await connection.rollback();
                console.error('syncStokDariKartuStok error:', syncError);
            } finally {
                if (lockDidapat) {
                    await connection.query(`SELECT RELEASE_LOCK('kopsa_input_kasir')`).catch(() => {});
                }
                connection.release();
            }
        }

        const [rows] = await connKopsas.query<RowDataPacket[]>(
            `SELECT 
                i.kode, 
                i.barcode, 
                i.nama, 
                i.stok, 
                i.satuan, 
                i.rak, 
                i.jenis, 
                i.stok_minimal AS stokMinimal, 
                i.status,
                h.harga_beli AS hargaBeli,
                h.harga_jual AS hargaJual
            FROM items i
            LEFT JOIN (
                SELECT hi.kd_item, hi.harga_beli, hi.harga_jual
                FROM harga_item hi
                JOIN (
                    SELECT kd_item, MAX(tanggal) AS tanggal
                    FROM harga_item
                    GROUP BY kd_item
                ) hm ON hm.kd_item = hi.kd_item AND hm.tanggal = hi.tanggal
            ) h ON h.kd_item = i.kode
            WHERE i.status <> '2'
            ORDER BY i.kode ASC`
        );
        const items = rows as Items[];

        res.status(200).json(items);
    } catch (error) {
        console.error('getItemController error:', error);
        res.status(400).json({ message: 'terjadi kesalahan pada server' });
    }
}

export const searchItemController = async (req: Request, res: Response) => {
    const search = req.query.q || '';

    if (!search) return res.json([]);

    try {
        const [rows] = await connKopsas.query<RowDataPacket[]>(
            `SELECT 
                i.kode AS kodeItem, 
                i.barcode, 
                i.nama AS namaItem, 
                i.jenis, 
                i.stok AS jumlah, 
                i.satuan,
                (
                    SELECT h.harga_jual
                    FROM harga_item h
                    WHERE h.kd_item = i.kode
                    ORDER BY h.tanggal DESC
                    LIMIT 1
                ) AS harga
            FROM items i
            WHERE i.status <> '2'
            AND (i.barcode LIKE ? OR i.nama LIKE ?)
            ORDER BY i.kode ASC`,
            [`%${search}%`, `%${search}%`]
        );
        const items = rows as Items[];

        res.status(200).json(items);
    } catch (error) {
        res.status(400).json({ message: 'terjadi kesalahan pada server' });
    }
}

export const deleteItemController = async (req: Request, res: Response) => {
    const { kode, role } = req.body;

    const pesanIzin = await cekIzin(role, "item.hapus");
    if (pesanIzin) return res.status(403).json({ message: pesanIzin });

    const connection = await connKopsas.getConnection();

    try {
        await connection.beginTransaction();

        await connection.query<RowDataPacket[]>(
            `DELETE FROM items WHERE kode = ?`, [kode]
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

export const getHistoryHargaItemController = async (req: Request, res: Response) => {
    const { kode } = req.body;

    if (!kode) {
        return res.status(400).json({ message: 'kode wajib diisi' });
    }

    try {
        const [rows] = await connKopsas.query<RowDataPacket[]>(
            `SELECT
                h.tanggal AS tanggal,
                h.harga_beli AS harga_beli,
                h.harga_jual AS harga_jual,
                COALESCE((
                    SELECT COALESCE(p.nama_supplier, s.nama)
                    FROM pembelian p
                    INNER JOIN pembelian_detail pd ON pd.id_transaksi = p.id_transaksi
                    LEFT JOIN supplier s ON s.kode = p.kd_supplier
                    WHERE pd.kd_item = h.kd_item
                      AND DATE(p.tanggal) = DATE(h.tanggal)
                    ORDER BY p.tanggal DESC, p.id_transaksi DESC
                    LIMIT 1
                ), '-') AS supplier
            FROM harga_item h
            WHERE h.kd_item = ?
            ORDER BY h.tanggal ASC`,
            [kode]
        );

        // Hanya ambil baris saat harga beli / harga jual berubah dari sebelumnya
        const historyHarga: { tanggal: any; harga_beli: number; harga_jual: number | null; supplier: string }[] = [];

        for (const row of rows) {
            const hargaBeli = Number(row.harga_beli);
            const hargaJual = row.harga_jual !== null ? Number(row.harga_jual) : null;
            const last = historyHarga[historyHarga.length - 1];

            if (last && last.harga_beli === hargaBeli && last.harga_jual === hargaJual) continue;

            historyHarga.push({
                tanggal: row.tanggal,
                harga_beli: hargaBeli,
                harga_jual: hargaJual,
                supplier: row.supplier,
            });
        }

        res.status(200).json({ data: historyHarga.reverse() });
    } catch (error) {
        console.error(error);
        res.status(500).json({ message: 'Terjadi kesalahan pada server' });
    }
}

export const getStockItemController = async (req: Request, res: Response) => {
    const { kode, tanggal_awal, tanggal_akhir } = req.body;

    if (!kode || !tanggal_awal || !tanggal_akhir) {
        return res.status(400).json({ message: 'kode, tanggal_awal, dan tanggal_akhir wajib diisi' });
    }

    try {
        const [pembelianRows] = await connKopsas.query<RowDataPacket[]>(
            `SELECT 
                p.id_transaksi AS no_transaksi,
                p.tanggal AS tanggal,
                'Pembelian' AS keterangan,
                pd.jumlah AS masuk,
                0 AS keluar,
                NULL AS saldo_son,
                COALESCE(s.nama, '-') AS pelanggan
            FROM pembelian p
            INNER JOIN pembelian_detail pd ON pd.id_transaksi = p.id_transaksi
            LEFT JOIN supplier s ON s.kode = p.kd_supplier
            WHERE pd.kd_item = ?
               AND DATE(p.tanggal) BETWEEN ? AND ?`,
            [kode, tanggal_awal, tanggal_akhir]
        );

        const [kasirRows] = await connKopsas.query<RowDataPacket[]>(
            `SELECT 
                k.id_transaksi AS no_transaksi,
                k.tanggal AS tanggal,
                'Penjualan' AS keterangan,
                0 AS masuk,
                kd.jumlah AS keluar,
                NULL AS saldo_son,
                COALESCE(k.nama_pelanggan, '-') AS pelanggan
            FROM kasir k
            INNER JOIN kasir_detail kd ON kd.id_transaksi = k.id_transaksi
            WHERE kd.kd_item = ?
               AND DATE(k.tanggal) BETWEEN ? AND ?`,
            [kode, tanggal_awal, tanggal_akhir]
        );

        // SON: masuk/keluar tetap ditampilkan dari selisih (untuk informasi),
        // tapi saldo di-reset ke jumlah fisik hasil opname
        const [sonRows] = await connKopsas.query<RowDataPacket[]>(
            `SELECT 
                s.id_son AS no_transaksi,
                s.tanggal AS tanggal,
                'Stok Opname' AS keterangan,
                CASE WHEN sd.selisih > 0 THEN sd.selisih ELSE 0 END AS masuk,
                CASE WHEN sd.selisih < 0 THEN ABS(sd.selisih) ELSE 0 END AS keluar,
                sd.stok_fisik AS saldo_son,
                COALESCE(s.user_buat, '-') AS pelanggan
            FROM son s
            INNER JOIN son_detail sd ON sd.id_son = s.id_son
            WHERE sd.kd_item = ?
               AND DATE(s.tanggal) BETWEEN ? AND ?`,
            [kode, tanggal_awal, tanggal_akhir]
        );

        const combinedRows = [...pembelianRows, ...kasirRows, ...sonRows].sort((a, b) => {
            const dateA = new Date(a.tanggal).getTime();
            const dateB = new Date(b.tanggal).getTime();
            return dateA - dateB;
        });

        let saldo = 0;
        const kartuStok = combinedRows.map((row) => {
            if (row.keterangan === 'Stok Opname' && row.saldo_son !== null) {
                // RESET saldo sesuai jumlah SON
                saldo = Number(row.saldo_son);
            } else {
                saldo += Number(row.masuk) - Number(row.keluar);
            }

            return {
                no_transaksi: row.no_transaksi,
                tanggal: row.tanggal,
                keterangan: row.keterangan,
                masuk: Number(row.masuk),
                keluar: Number(row.keluar),
                saldo,
                pelanggan: row.pelanggan,
            };
        });

        res.status(200).json({ data: kartuStok });
    } catch (error) {
        console.error(error);
        res.status(500).json({ message: 'Terjadi kesalahan pada server' });
    }
}