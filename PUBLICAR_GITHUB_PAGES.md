# Como Publicar a Página Web no GitHub Pages (100% Gratuito)

Como o processamento ocorre diretamente no navegador do usuário via **ONNX Runtime Web (WebAssembly)**, todo o sistema roda em **páginas estáticas** no GitHub Pages — sem servidor pago, sem cartão de crédito, sem hibernação e sem enviar as imagens do usuário para fora do computador dele.

---

## Passo 1 — Gerar e converter os modelos no Colab (uma única vez)

1. Abra [`notebooks/11_treinar_salvar_modelos_finais.ipynb`](../notebooks/11_treinar_salvar_modelos_finais.ipynb) no Google Colab com GPU ativada.
2. Execute todas as células. O notebook irá:
   - Treinar `Attention U-Net (SWIR-6)` e `U-Net (SWIR-6)` sobre os 36 reservatórios do *benchmark*;
   - Salvar os pesos `.h5` leves em `models/`;
   - Converter automaticamente ambos para **ONNX** em:
     - `docs/models/attention_unet_swir6.onnx`
     - `docs/models/unet_swir6.onnx`
   - Validar que a diferença numérica máxima entre Keras e ONNX é `< 1e-4`.

---

## Passo 2 — Enviar a pasta `docs/` para o GitHub

Certifique-se de incluir no repositório GitHub:

- `docs/index.html`
- `docs/style.css`
- `docs/app.js`
- `docs/models/attention_unet_swir6.onnx`
- `docs/models/unet_swir6.onnx`

> **Tamanho dos arquivos:** os modelos `.onnx` gerados com `include_optimizer=False` / `tf2onnx` têm tipicamente ~7–9 MB cada (bem abaixo do limite de 100 MB por arquivo do GitHub, dispensando até Git LFS).

---

## Passo 3 — Ativar o GitHub Pages

1. No seu repositório no GitHub, acesse **Settings → Pages**.
2. Em **Build and deployment → Source**, selecione **Deploy from a branch**.
3. Em **Branch**, escolha `main` (ou `master`) e selecione a pasta **`/docs`**, depois clique em **Save**.
4. Aguarde ~1–2 minutos. O GitHub exibirá o endereço público da sua página:
   `https://<seu-usuario>.github.io/<nome-do-repositorio>/`

---

## Testar localmente antes de publicar

Por segurança de navegador (`fetch` de arquivos `.onnx`), não abra `index.html` com duplo-clique (`file://`). Sirva a pasta `docs/` localmente com um servidor HTTP simples:

```bash
cd docs
python -m http.server 8000
```

Depois acesse `http://localhost:8000` no navegador.
