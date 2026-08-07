import { StrictMode, createElement as h } from "react";
import { createRoot } from "react-dom/client";
import { App } from "./app.js";
import { createHttpProductApi } from "./api.js";
import "./styles.css";

const root = document.querySelector<HTMLElement>("#root");
if (root === null) throw new Error("Missing #root mount point");
const productApi = new URLSearchParams(window.location.search).has("live")
  ? createHttpProductApi("http://127.0.0.1:4777")
  : undefined;
createRoot(root).render(h(StrictMode, null, h(App, productApi === undefined ? {} : { api: productApi })));
