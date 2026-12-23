import { Router } from "express";
import { getBonPayrollController, hapusBonPayrollController, kirimBonPayrollController } from "../controllers/bonPayrollController";

const bonPayrollRouter = Router();

bonPayrollRouter.post("/get-bon-payroll", getBonPayrollController);
bonPayrollRouter.post("/kirim-bon-payroll", kirimBonPayrollController);
bonPayrollRouter.post("/hapus-bon-payroll", hapusBonPayrollController);

export default bonPayrollRouter;
