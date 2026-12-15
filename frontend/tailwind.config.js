/** @type {import('tailwindcss').Config} */
export default {
  content: ['./index.html', './src/**/*.{ts,tsx}'],
  theme: {
    extend: {
      colors: {
        forest: { 50: '#f0f7f2', 100: '#dcefe2', 200: '#b9dfc6', 300: '#8cc7a2', 400: '#5aa87a', 500: '#3a8a5c', 600: '#2a6f48', 700: '#22583b', 800: '#1c4630', 900: '#163a28', 950: '#0b2016' },
      },
      fontFamily: { sans: ['"Segoe UI"', 'Roboto', '"Noto Sans Arabic"', 'Tahoma', 'sans-serif'] },
    },
  },
  plugins: [],
};
