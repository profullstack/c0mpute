// noVNC ships no types. The desktop app narrows the default export to the
// small RFB surface it uses (src/app/desktop/desktop-app.tsx).
declare module "@novnc/novnc" {
  const RFB: unknown;
  export default RFB;
}
