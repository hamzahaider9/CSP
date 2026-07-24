/** @type {import('tailwindcss').Config} */
export default {
  content: ['./web/index.html', './web/src/**/*.{js,jsx}'],
  theme: { extend: {} },
  // The UI builds some class names dynamically (e.g. `bg-${tone}-900` in the
  // Tag/Panel atoms), which Tailwind's static scanner can't see. Safelist the
  // tone × utility combinations actually used so they survive the build.
  safelist: [
    {
      pattern: /(bg|text|border)-(zinc|emerald|red|amber|sky)-(200|300|400|500|600|700|800|900)/,
    },
    {
      pattern: /bg-(emerald|red|amber|sky|zinc)-(400|500)\/(5|10|20|25|80)/,
    },
  ],
  plugins: [],
};
