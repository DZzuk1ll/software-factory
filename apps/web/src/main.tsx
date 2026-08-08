import { StrictMode } from "react";
import { createRoot } from "react-dom/client";
import { App } from "./app.js";
import { createPreviewProductApi } from "./preview-api.js";
import "./styles.css";

const root = document.querySelector<HTMLElement>("#root");
if (root === null) throw new Error("Missing #root mount point");
const preview = new URLSearchParams(window.location.search).get("preview") === "1";
createRoot(root).render(<StrictMode><App {...(preview ? { api: createPreviewProductApi() } : {})} preview={preview} /></StrictMode>);
