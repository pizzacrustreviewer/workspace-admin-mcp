import { google } from "googleapis";
import { AppConfig } from "../config.js";

export function createGoogleAuth(config: AppConfig, scopes: string[]) {
  return new google.auth.JWT({
    email: config.serviceAccountEmail,
    key: config.serviceAccountPrivateKey,
    scopes,
    subject: config.delegatedAdmin
  });
}
