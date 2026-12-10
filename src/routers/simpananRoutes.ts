import { Router } from "express";
import {
    deleteSimpananController,
    getSaldoSimpananController,
    getSimpananController,
    inputSimpananController,
    updateSimpananController,
} from "../controllers/simpananController";

const simpananRouter = Router();

simpananRouter.post("/get-simpanan", getSimpananController);
simpananRouter.post("/get-saldo-simpanan", getSaldoSimpananController);
simpananRouter.post("/input-simpanan", inputSimpananController);
simpananRouter.post("/update-simpanan", updateSimpananController);
simpananRouter.post("/delete-simpanan", deleteSimpananController);

export default simpananRouter;
