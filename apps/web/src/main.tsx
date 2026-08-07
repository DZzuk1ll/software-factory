import { StrictMode } from "react";
import { createRoot } from "react-dom/client";
import { App } from "./app.js";
import "./styles.css";

const root = document.querySelector<HTMLElement>("#root");
if (root === null) throw new Error("Missing #root mount point");
createRoot(root).render(<StrictMode><App /></StrictMode>);
