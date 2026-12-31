import "@fontsource-variable/manrope";
import "./globals.css";

export const metadata = {
  title: "Тихо — дома для отдыха",
  description: "Найдите свой дом в горах, в лесу или у воды.",
};

export default function Layout({ children }: { children: React.ReactNode }) {
  return (
    <html lang="ru">
      <body>{children}</body>
    </html>
  );
}
