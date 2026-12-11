import { Router } from "express";
import {
    getTagihanPulsaController,
    getTitipanDanaController,
    hapusTagihanPulsaController,
    hapusTitipanDanaController,
    simpanTagihanPulsaController,
    simpanTitipanDanaController,
} from "../controllers/titipanDanaController";

const titipanDanaRouter = Router();

titipanDanaRouter.post("/get-titipan-dana", getTitipanDanaController);
titipanDanaRouter.post("/simpan-titipan-dana", simpanTitipanDanaController);
titipanDanaRouter.post("/hapus-titipan-dana", hapusTitipanDanaController);
titipanDanaRouter.post("/get-tagihan-pulsa", getTagihanPulsaController);
titipanDanaRouter.post("/simpan-tagihan-pulsa", simpanTagihanPulsaController);
titipanDanaRouter.post("/hapus-tagihan-pulsa", hapusTagihanPulsaController);

export default titipanDanaRouter;
