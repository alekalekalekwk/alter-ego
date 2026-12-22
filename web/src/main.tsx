import { createRoot } from "react-dom/client";
import { App } from "./App.tsx";
import "./style.css";

if (navigator.userAgent.includes("Electron")) document.documentElement.classList.add("desktop");

createRoot(document.getElementById("root")!).render(<App />);
