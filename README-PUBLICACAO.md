# Salinha — versão sem login e sem banco de dados

Esta build não possui cadastro, login, contas, sessões ou conexão com Turso/SQLite. Cada pessoa informa um apelido ao entrar na sala. O servidor não persiste dados de usuários.

## Arquivos
- `index.html`: interface com área de transmissão separada da coluna de participantes; cartões de câmera arrastáveis e redimensionáveis dentro da coluna; barra inferior centralizada.
- `server.js`: sinalização WebSocket para salas e comunicação WebRTC, sem autenticação e sem banco de dados.

## Publicação do servidor
- Node.js 22.16.0 ou superior.
- Instalar dependências: `npm install --omit=dev`
- Inicializar: `npm start`
- Porta: `process.env.PORT` (padrão 3000).
- Expor a porta 3000 em HTTP na hospedagem. WebSocket usa a mesma origem.
- Opcional: definir `ALLOWED_ORIGIN` com a URL pública do site, por exemplo `https://seu-site.netlify.app`. Se não definida, o servidor permite qualquer origem.
- Opcional: `ICE_SERVERS` como uma lista JSON de servidores ICE. Por padrão, usa STUN público do Google.

## Publicação da interface
Publique `index.html` no Netlify. Depois, edite a constante `SERVER_URL` no início do script do `index.html` para a URL HTTPS pública do servidor Node.js. A interface deriva automaticamente o endereço WSS.

## Limitações
- Sem login, o apelido não é guardado numa conta e precisa ser informado novamente em cada entrada.
- As salas são mantidas em memória pelo servidor; reiniciar o servidor desconecta os participantes.
- O servidor apenas faz sinalização; áudio, vídeo e compartilhamento de tela trafegam por WebRTC entre os participantes.
