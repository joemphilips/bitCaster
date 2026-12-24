import { StrictMode } from "react";
import { createRoot } from "react-dom/client";
import "./index.css";
import "./i18n";
import App from "./App";
import { AccountStart, accountStart } from "./components/login/AccountStart";
import { guardStoredNostrIdentity } from "./lib/identityOps";
import { removeReleaseEightPasskeyList } from "./lib/browserPasskeyRecord";
import { listenForInstallPrompt } from "./lib/pushPermission";

const root = document.getElementById("root");
if (!root) throw new Error("Root element not found");

guardStoredNostrIdentity();

// The browser can offer the install before the first render (ADR-059 decision 5).
listenForInstallPrompt();

const app = createRoot(root);
async function start() {
  const status = await accountStart();
  if (status !== "ready") return app.render(<AccountStart failure={status} retry={start} />);
  removeReleaseEightPasskeyList();
  app.render(
    <StrictMode>
      <App />
    </StrictMode>,
  );
}
void start();
