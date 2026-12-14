# Salinha — publicação na Netlify + Render

O site está dividido em duas partes:
- **Netlify:** publica `index.html`.
- **Render:** executa `server.js`, responsável pelas salas, sinalização WebRTC, chat e rota `/ice`.

## 1. Publicar o servidor no Render

1. Envie esta pasta para um repositório GitHub.
2. No Render, crie um **New Web Service** e conecte o repositório.
3. Configure:
   - Runtime: Node
   - Build Command: `npm install --omit=dev`
   - Start Command: `npm start`
4. Após o deploy, copie o endereço HTTPS gerado, por exemplo `https://salinha-servidor.onrender.com`.
5. No arquivo `index.html`, substitua `https://SEU-SERVIDOR.onrender.com` pelo endereço real do serviço.
6. Faça commit/push da alteração.

## 2. Publicar o site na Netlify

1. Conecte o mesmo repositório à Netlify (ou faça deploy manual desta pasta).
2. Build command: deixe vazio.
3. Publish directory: `.` (raiz do projeto).
4. Publique novamente.

## 3. Verificar

Abra `https://SEU-SERVIDOR.onrender.com/health`. Deve aparecer:
`{"ok":true,"service":"salinha"}`

Depois abra o endereço da Netlify e teste criar/entrar em uma sala em duas janelas ou dispositivos.

## Observações importantes

- O serviço gratuito do Render pode entrar em suspensão quando fica sem uso; a primeira conexão após a suspensão pode demorar.
- O servidor usa STUN público por padrão. Em algumas redes restritivas, áudio/vídeo/tela podem precisar de um serviço TURN configurado pela variável `ICE_SERVERS` no Render.
- A variável `ALLOWED_ORIGIN` pode ser definida no Render com o domínio público da Netlify para restringir o acesso HTTP à rota `/ice`. Enquanto estiver como `*`, qualquer origem pode consultar essa configuração.
- O WebSocket é usado para sinalização e chat; o áudio/vídeo/tela trafegam por WebRTC entre os participantes.
