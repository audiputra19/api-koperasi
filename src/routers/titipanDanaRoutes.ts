import { Router } from "express";
import {
    getTitipanDanaController,
    hapusTitipanDanaController,
    simpanTitipanDanaController,
} from "../controllers/titipanDanaController";

const titipanDanaRouter = Router();

titipanDanaRouter.post("/get-titipan-dana", getTitipanDanaController);
titipanDanaRouter.post("/simpan-titipan-dana", simpanTitipanDanaController);
titipanDanaRouter.post("/hapus-titipan-dana", hapusTitipanDanaController);

export default titipanDanaRouter;
