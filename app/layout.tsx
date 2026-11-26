import type { Metadata, Viewport } from "next";
import { Geist, Geist_Mono } from "next/font/google";
import "./globals.css";
import { DashboardProvider } from "./components/DashboardProvider";
import GlobalToast from "./components/GlobalToast";
import ServiceWorkerRegister from "./components/ServiceWorkerRegister";
import { THEME_INIT_SCRIPT } from "./lib/theme";

const geistSans = Geist({
  variable: "--font-geist-sans",
  subsets: ["latin"],
});

const geistMono = Geist_Mono({
  variable: "--font-geist-mono",
  subsets: ["latin"],
});

export const metadata: Metadata = {
  title: 'Aether ERP | Potencia tu negocio',
  description: 'Sistema ERP para la gestión inteligente de tu empresa.',
  // Habilita el arranque en pantalla completa al instalar en iOS.
  appleWebApp: {
    capable: true,
    title: 'Aether POS',
    statusBarStyle: 'black-translucent',
  },
};

export const viewport: Viewport = {
  // Ancho real del dispositivo y bloqueo del zoom por gesto: en un POS táctil el
  // "pinch-to-zoom" accidental descuadra la interfaz de cobro. `viewportFit:
  // "cover"` deja que la app pinte bajo el notch/barras cuando corre instalada.
  width: 'device-width',
  initialScale: 1,
  maximumScale: 1,
  userScalable: false,
  viewportFit: 'cover',
  // Teclado virtual de Android: `resizes-content` encoge el viewport (y con él
  // el layout) en vez de limitarse a desplazar la ventana visual. En las
  // terminales POS de gama baja eso evita el reescalado brusco y el layout
  // thrashing al abrir el teclado sobre un modal de cobro.
  interactiveWidget: 'resizes-content',
  // El tema lo decide el usuario en Configuración; la app soporta los dos.
  colorScheme: 'light dark',
  themeColor: '#7c3aed',
};

export default function RootLayout({
  children,
}: Readonly<{
  children: React.ReactNode;
}>) {
  return (
    <html
      lang="en"
      className={`${geistSans.variable} ${geistMono.variable} h-full antialiased`}
      /* El script de <head> le añade `light`/`dark` a <html> antes de hidratar. */
      suppressHydrationWarning
    >
      <head>
        {/* Aplica el tema guardado mientras el navegador parsea el HTML, o sea
            antes del primer pintado: sin esto, abrir la app en modo claro
            mostraría un destello oscuro en cada recarga. */}
        <script dangerouslySetInnerHTML={{ __html: THEME_INIT_SCRIPT }} />
      </head>
      <body className="min-h-full flex flex-col">
        <DashboardProvider>
          {children}
          <GlobalToast />
        </DashboardProvider>
        <ServiceWorkerRegister />
      </body>
    </html>
  );
}
