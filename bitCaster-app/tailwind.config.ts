import type { Config } from "tailwindcss";

export default {
  darkMode: "class",
  content: ["./index.html", "./src/**/*.{ts,tsx}"],
  theme: {
    extend: {
      fontFamily: {
        sans: ["Inter", "ui-sans-serif", "system-ui", "sans-serif"],
        mono: ["JetBrains Mono", "ui-monospace", "monospace"],
      },
      colors: {
        bitcoin: "#f7931a",
        accent: "#f7931a",
        bg: {
          primary: "#0a0a0a",
        },
      },
      // Short movements of the interface. `enter-*` plays once when a part appears.
      // The style sheet turns all of them off for a user who asked for less motion.
      keyframes: {
        "enter-fade": { from: { opacity: "0" } },
        "enter-rise": { from: { opacity: "0", transform: "translateY(10px)" } },
        "enter-drop": { from: { opacity: "0", transform: "translateY(-8px)" } },
        "enter-sheet": { from: { transform: "translateY(100%)" } },
        "enter-scale": { from: { opacity: "0", transform: "scale(0.96)" } },
        "enter-pop": {
          from: { opacity: "0", transform: "scale(0.6)" },
          "70%": { transform: "scale(1.12)" },
        },
      },
      animation: {
        "enter-fade": "enter-fade 200ms ease-out backwards",
        "enter-rise": "enter-rise 260ms cubic-bezier(0.2, 0.8, 0.2, 1) backwards",
        "enter-drop": "enter-drop 200ms cubic-bezier(0.2, 0.8, 0.2, 1) backwards",
        "enter-sheet": "enter-sheet 280ms cubic-bezier(0.2, 0.8, 0.2, 1) backwards",
        "enter-scale": "enter-scale 180ms cubic-bezier(0.2, 0.8, 0.2, 1) backwards",
        "enter-pop": "enter-pop 260ms cubic-bezier(0.2, 0.8, 0.2, 1) backwards",
      },
    },
  },
  plugins: [],
} satisfies Config;
