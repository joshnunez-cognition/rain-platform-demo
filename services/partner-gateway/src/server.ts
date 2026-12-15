import { createApp } from './app';

const port = Number(process.env.PORT ?? 4002);
createApp().listen(port, () => {
  console.log(`partner-gateway listening on :${port}`);
});
