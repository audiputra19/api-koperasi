import { Router } from "express";
import {
    getTitipanDanaController,
    hapusTitipanDanaController,
    simpanTitipanDanaController,
} from "../controllers/titipanDanaController";
import {
    getTagihanPulsaController,
    hapusTagihanPulsaController,
    simpanTagihanPulsaController,
} from "../controllers/tagihanPulsaController";

const titipanDanaRouter = Router();

titipanDanaRouter.post("/get-titipan-dana", getTitipanDanaController);
titipanDanaRouter.post("/simpan-titipan-dana", simpanTitipanDanaController);
titipanDanaRouter.post("/hapus-titipan-dana", hapusTitipanDanaController);
titipanDanaRouter.post("/get-tagihan-pulsa", getTagihanPulsaController);
// tagihan pulsa per transaksi (idPulsa ada = ubah)
titipanDanaRouter.post("/simpan-tagihan-pulsa", simpanTagihanPulsaController);
titipanDanaRouter.post("/hapus-tagihan-pulsa", hapusTagihanPulsaController);

export default titipanDanaRouter;
