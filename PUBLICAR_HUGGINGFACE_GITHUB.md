# Como Publicar o App Web (Hugging Face Spaces + GitHub Pages)

Este guia mostra como colocar a página interativa no ar gratuitamente para que qualquer usuário externo selecione o modelo (`Attention U-Net` ou `U-Net`), envie imagens Sentinel-2 (`.tif`) e baixe diretamente os polígonos de borda (`.gpkg`) e a planilha de área/perímetro (`resumo_bordas.csv`).

---

## Etapa 1 — Gerar os dois arquivos `.h5` leves (~8 MB cada)

Antes de subir os arquivos, execute **uma única vez** no Google Colab (GPU) o notebook [`notebooks/11_treinar_salvar_modelos_finais.ipynb`](../notebooks/11_treinar_salvar_modelos_finais.ipynb).

Ele salva em `models/` com `include_optimizer=False` (reduzindo o peso de ~24 MB para ~8 MB para inferência web rápida):

- `models/modelo_artigo_attention_unet_swir.h5`
- `models/modelo_artigo_unet_swir.h5`

---

## Etapa 2 — Testar localmente (opcional)

No seu computador ou servidor com Python 3.10–3.12:

```bash
pip install -r requirements_spaces.txt
python app.py
```

Depois abra `http://127.0.0.1:7860` no navegador.

---

## Etapa 3 — Publicar gratuitamente no Hugging Face Spaces (Execução Python + TensorFlow + GeoPackage)

O **GitHub Pages** hospeda apenas sites estáticos (HTML/JS) e não roda TensorFlow/GDAL/GeoPandas no servidor. A solução gratuita padrão é hospedar o backend Python em um **Hugging Face Space (Gradio)** e, se desejar, incorporá-lo no seu site do GitHub Pages.

1. Crie uma conta gratuita em [huggingface.co](https://huggingface.co/) e clique em **New Space**.
2. Preencha:
   - **Space name:** por exemplo, `sentinel2-bordas-reservatorios`
   - **License:** `mit` (ou a de sua preferência)
   - **Select the Space SDK:** **Gradio**
   - **Hardware:** `CPU basic (2 vCPU, 16 GB RAM) — Free`
3. No repositório do Space, crie o arquivo `README.md` com o cabeçalho YAML abaixo:

```yaml
---
title: Delimitação de Bordas Sentinel-2
emoji: 💧
colorFrom: blue
colorTo: cyan
sdk: gradio
sdk_version: 5.9.1
app_file: app.py
pinned: false
---
```

4. Envie para o Space (pela interface web **Files → Add file** ou via `git push`) apenas os arquivos necessários à execução:
   - `app.py`
   - `requirements_spaces.txt` (**renomeado para `requirements.txt`** na raiz do Space)
   - pasta `src/` (`__init__.py`, `config.py`, `dataset.py`, `geo_utils.py`, `inference.py`, `model.py`)
   - pasta `models/` contendo:
     - `modelo_artigo_attention_unet_swir.h5`
     - `modelo_artigo_unet_swir.h5`

   > **Dica sobre arquivos `.h5` grandes:** no Hugging Face Spaces, arquivos binários maiores que 10 MB exigem **Git LFS** (ou envie pela aba *Files → Upload files* no navegador, que usa LFS automaticamente). Se preferir não subir os `.h5` no Git do Space, hospede-os em um *GitHub Release* e defina as variáveis de ambiente `MODEL_URL_ATTENTION_UNET` e `MODEL_URL_UNET` em **Space Settings → Variables and secrets**.

5. Aguarde a compilação automática (~3–5 min). Quando aparecer **Running**, o link público `https://huggingface.co/spaces/SEU_USUARIO/sentinel2-bordas-reservatorios` estará pronto para enviar a qualquer usuário externo.

---

## Etapa 4 — Embutir no seu site do GitHub Pages (opcional)

Se você quiser divulgar um endereço `https://SEU_USUARIO.github.io/seu-repositorio/` apontando para a aplicação em tela cheia, crie um arquivo `docs/index.html` (ou `index.html` na branch `gh-pages`) com o código abaixo e habilite **Settings → Pages** no GitHub:

```html
<!DOCTYPE html>
<html lang="pt-BR">
<head>
  <meta charset="utf-8" />
  <meta name="viewport" content="width=device-width, initial-scale=1" />
  <title>Delimitação Automática de Bordas — Sentinel-2</title>
  <style>
    html, body { margin: 0; padding: 0; height: 100%; overflow: hidden; font-family: system-ui, sans-serif; }
    iframe { width: 100%; height: 100%; border: none; }
  </style>
</head>
<body>
  <iframe
    src="https://SEU_USUARIO-sentinel2-bordas-reservatorios.hf.space"
    title="Delimitação de Bordas de Reservatórios Sentinel-2"
    allow="clipboard-write"
  ></iframe>
</body>
</html>
```

*(Substitua `SEU_USUARIO-sentinel2-bordas-reservatorios.hf.space` pela URL direta `.hf.space` exibida no menu **Embed this Space** do seu Space no Hugging Face.)*
