import { StrictMode } from "react";
import { createRoot } from "react-dom/client";
import "./index.css";
import "./i18n";
import App from "./App";
import { guardStoredNostrIdentity } from "./lib/identityOps";
import { removeReleaseEightPasskeyList } from "./lib/browserPasskeyRecord";
import { listenForInstallPrompt } from "./lib/pushPermission";

const root = document.getElementById("root");
if (!root) throw new Error("Root element not found");

guardStoredNostrIdentity();
removeReleaseEightPasskeyList();
// The browser can offer the install before the first render (ADR-059 decision 5).
listenForInstallPrompt();

createRoot(root).render(
  <StrictMode>
    <App />
  </StrictMode>,
);
