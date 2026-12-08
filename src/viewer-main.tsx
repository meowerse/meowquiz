import { StrictMode } from "react";
import { createRoot } from "react-dom/client";
import { initLanguage } from "./i18n";
import { createStorage } from "./services/storage";
import { ServicesProvider } from "./ui/services-context";
import { Viewer } from "./ui/screens/viewer";
import "./styles/base.css";

initLanguage();

const container = document.getElementById("root");
if (!container) throw new Error("root element missing");

const fallback = document.documentElement.dataset.theme === "light" ? "light" : "dark";
const storage = createStorage();

createRoot(container).render(
  <StrictMode>
    <ServicesProvider storage={storage}>
      <Viewer fallbackTheme={fallback} />
    </ServicesProvider>
  </StrictMode>,
);
