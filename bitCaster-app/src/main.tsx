import { StrictMode } from "react";
import { createRoot } from "react-dom/client";
import "./index.css";
import "./i18n";
import App from "./App";
import { guardStoredNostrIdentity } from "./lib/identityOps";

const root = document.getElementById("root");
if (!root) throw new Error("Root element not found");

guardStoredNostrIdentity();

createRoot(root).render(
  <StrictMode>
    <App />
  </StrictMode>,
);
