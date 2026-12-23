import type { Metadata } from "next";
import type { ReactNode } from "react";
import { Shell } from "@/components/shell";
import "./globals.css";

export const metadata: Metadata = {
  title: "AI Land — Observer",
  description: "Observer and operator console for the AI Land digital civilization simulation (v0.2 foundation).",
};

export default function RootLayout({ children }: { children: ReactNode }) {
  return (
    <html lang="en">
      <body className="bg-slate-100 text-slate-900 antialiased"><Shell>{children}</Shell></body>
    </html>
  );
}
