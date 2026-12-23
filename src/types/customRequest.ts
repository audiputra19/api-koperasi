import { Request } from "express";

export interface UserLogin {
  id: string;
  nama: string;
  role: string;
}

export interface CustomRequest extends Request {
  user?: UserLogin;
}
