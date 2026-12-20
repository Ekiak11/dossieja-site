# nfse-relay + gerador de DANFSe da Receita (modelo oficial NT 008) no mesmo serviço do Cloud Run.
FROM golang:1.27.1 AS danfse
WORKDIR /src
# Versão fixa do gerador (ReceitaFederal/calculadora-rtc-gerador-danfse, licença MIT)
ARG DANFSE_COMMIT=8d79e6b2f7fad6375340afcb51c85ed370c64a14
RUN git clone https://github.com/ReceitaFederal/calculadora-rtc-gerador-danfse . && git checkout "$DANFSE_COMMIT"
RUN CGO_ENABLED=0 GOOS=linux GOARCH=amd64 go build -o /danfse-service ./cmd/danfse

FROM node:22-alpine
RUN apk add --no-cache ca-certificates tzdata
ENV TZ=America/Sao_Paulo NODE_ENV=production
WORKDIR /app
COPY --from=danfse /danfse-service /app/danfse-service
COPY package.json server.js ./
EXPOSE 8080
CMD ["node", "server.js"]
