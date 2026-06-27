# Tank Wallz Multiplayer

Run the server:

```powershell
npm start
```

Open the game locally:

```text
http://localhost:3000
```

Expose it with ngrok:

```powershell
ngrok http 3000
```

Share the ngrok `https://...ngrok...` URL with the second player. The first two connected browsers are players; any extra browsers spectate.

Controls use French AZERTY layout:

```text
Z/S: drive forward/back
Q/D: rotate hull
Mouse: aim turret
Click/Space: fire
R: restart after a round ends
```

Arrow keys also work as a fallback for driving and turning.
