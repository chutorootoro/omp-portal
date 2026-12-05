export const metadata = {
  title: "Sign in · omp-portal",
  description: "Sign in to omp-portal",
};

export default function LoginLayout({
  children,
}: {
  children: React.ReactNode;
}) {
  return (
    <html lang="en">
      <head>
        <meta charSet="utf-8" />
        <meta name="viewport" content="width=device-width, initial-scale=1" />
        <link rel="preconnect" href="https://fonts.googleapis.com" />
        <link rel="preconnect" href="https://fonts.gstatic.com" crossOrigin="" />
        <link
          href="https://fonts.googleapis.com/css2?family=Inter:wght@400;500;600&family=Geist+Mono:wght@400;500&display=swap"
          rel="stylesheet"
        />
        <style>{`
          :root {
            --canvas: #000000;
            --surface-card: #0a0a0c;
            --surface-deep: #06060a;
            --ink: #fcfdff;
            --body: rgba(252, 253, 255, 0.86);
            --charcoal: rgba(252, 253, 255, 0.7);
            --mute: #a1a4a5;
            --hairline: rgba(255, 255, 255, 0.06);
            --hairline-strong: rgba(255, 255, 255, 0.14);
            --primary: #fcfdff;
            --primary-on: #000000;
            --accent-blue: #3b9eff;
            --accent-blue-glow: rgba(0, 117, 255, 0.34);
            --accent-green: #11ff99;
            --accent-red: #ff2047;
            --radius-md: 8px;
            --radius-lg: 12px;
          }
          * { box-sizing: border-box; }
          html, body {
            margin: 0;
            padding: 0;
            min-height: 100vh;
            background: var(--canvas);
            color: var(--body);
            font-family: 'Inter', system-ui, -apple-system, BlinkMacSystemFont, 'Segoe UI', sans-serif;
            font-size: 16px;
            line-height: 1.5;
            -webkit-font-smoothing: antialiased;
          }
          .glow {
            position: fixed;
            top: -40vh;
            left: 50%;
            transform: translateX(-50%);
            width: 80vw;
            max-width: 600px;
            height: 60vh;
            background: radial-gradient(ellipse at center, var(--accent-blue-glow) 0%, transparent 70%);
            pointer-events: none;
            z-index: 0;
          }
          .container {
            position: relative;
            z-index: 1;
            max-width: 420px;
            margin: 0 auto;
            padding: 96px 24px 64px;
          }
          .card {
            background: var(--surface-card);
            border: 1px solid var(--hairline-strong);
            border-radius: var(--radius-lg);
            padding: 40px;
          }
          h1 {
            margin: 0 0 8px;
            color: var(--ink);
            font-family: Georgia, 'Times New Roman', serif;
            font-size: 48px;
            font-weight: 400;
            line-height: 1.0;
            letter-spacing: -0.5px;
          }
          .subtitle {
            margin: 0 0 32px;
            color: var(--charcoal);
            font-size: 16px;
          }
          label {
            display: block;
            margin-bottom: 8px;
            color: var(--mute);
            font-size: 14px;
            font-weight: 500;
          }
          input[type="text"], input[type="password"] {
            width: 100%;
            height: 48px;
            padding: 10px 14px;
            background: var(--surface-deep);
            border: 1px solid var(--hairline-strong);
            border-radius: var(--radius-md);
            color: var(--ink);
            font-family: 'Geist Mono', 'SF Mono', Consolas, monospace;
            font-size: 14px;
            outline: none;
            transition: border-color 0.15s ease;
          }
          input::placeholder { color: var(--mute); opacity: 0.6; }
          input:focus { border-color: var(--ink); }
          .hint {
            margin-top: 8px;
            color: var(--mute);
            font-size: 13px;
          }
          .actions { margin-top: 24px; }
          button {
            height: 40px;
            padding: 0 20px;
            background: var(--primary);
            color: var(--primary-on);
            border: none;
            border-radius: var(--radius-md);
            font-family: 'Inter', sans-serif;
            font-size: 14px;
            font-weight: 500;
            cursor: pointer;
            transition: background 0.15s ease, transform 0.05s ease;
            width: 100%;
          }
          button:hover { background: #e8eef5; }
          button:active { transform: translateY(1px); }
          button:disabled { opacity: 0.5; cursor: not-allowed; }
          .status {
            margin-top: 16px;
            padding: 12px 16px;
            border-radius: var(--radius-md);
            font-size: 14px;
            min-height: 20px;
          }
          .status.error {
            background: rgba(255, 32, 71, 0.08);
            border: 1px solid rgba(255, 32, 71, 0.25);
            color: var(--accent-red);
          }
          .footer {
            margin-top: 24px;
            text-align: center;
            color: var(--mute);
            font-size: 13px;
          }
          @media (max-width: 640px) {
            .container { padding: 64px 16px; }
            .card { padding: 24px; }
            h1 { font-size: 36px; }
          }
        `}</style>
      </head>
      <body>{children}</body>
    </html>
  );
}