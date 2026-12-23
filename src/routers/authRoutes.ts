import { Router } from "express";
import { loginController, me } from "../controllers/authController";

const authRouter = Router();
authRouter.post("/login", loginController);
authRouter.post("/me", me);

export default authRouter;
