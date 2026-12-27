import React from "react";
import ReactDOM from "react-dom/client";
import App from './App';
import './i18n'; // Import i18n config
import "./App.css";
import "./workbench.css";
import "./components/accounts/accountGrid.css";
import "./components/settings/settings.css";

import { isTauri } from "./utils/env";
// The native command respects quiet startup and restores the main window.
if (isTauri()) {
  import("@tauri-apps/api/core").then(({ invoke }) => invoke("show_main_window")).catch(console.error);
}

ReactDOM.createRoot(document.getElementById("root") as HTMLElement).render(
  <React.StrictMode>
    <App />

  </React.StrictMode>,
);
