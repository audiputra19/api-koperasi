import { Router } from "express";
import {
    deleteSimpananController,
    getSaldoSimpananController,
    getSimpananController,
    getSimpananRutinController,
    inputSimpananController,
    inputSimpananRutinController,
    updateSimpananController,
} from "../controllers/simpananController";

const simpananRouter = Router();

simpananRouter.post("/get-simpanan", getSimpananController);
simpananRouter.post("/get-saldo-simpanan", getSaldoSimpananController);
simpananRouter.post("/input-simpanan", inputSimpananController);
simpananRouter.post("/get-simpanan-rutin", getSimpananRutinController);
simpananRouter.post("/input-simpanan-rutin", inputSimpananRutinController);
simpananRouter.post("/update-simpanan", updateSimpananController);
simpananRouter.post("/delete-simpanan", deleteSimpananController);

export default simpananRouter;
