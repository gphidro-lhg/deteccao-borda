# Guia do Usuário Externo — Delimitação Automática de Bordas de Reservatórios (Sentinel-2)

Este guia orienta como preparar imagens Sentinel-2 e extrair automaticamente as bordas de reservatórios em formato vetorial (**GeoPackage `.gpkg`**) e planilha métrica (**`resumo_bordas.csv`**) utilizando o Google Colab, sem necessidade de instalar Python ou bibliotecas geoespaciais no computador local.

---

## 1. Requisitos das Imagens Sentinel-2

- **Produto:** Sentinel-2 MSI Nível 2A — reflectância de superfície (`COPERNICUS/S2_SR_HARMONIZED` no Google Earth Engine).
- **Resolução espacial:** `10 m` (bandas nativas de `20 m` reamostradas para `10 m`).
- **Formato:** GeoTIFF (`.tif` ou `.tiff`) com projeção georreferenciada preservada.
- **Escala radiométrica:** aceita automaticamente tanto escala inteira padrão L2A (`0–10000`) quanto reflectância já normalizada (`0–1`).
- **Bandas obrigatórias (`SWIR-6`):**

| Ordem Padrão (6 bandas) | Código Sentinel-2 | Nome Espectral | Resolução Nativa |
|---:|---|---|---:|
| 1 | `B4` | Red | 10 m |
| 2 | `B3` | Green | 10 m |
| 3 | `B2` | Blue | 10 m |
| 4 | `B8` | NIR | 10 m |
| 5 | `B11` | SWIR1 | 20 m → 10 m |
| 6 | `B12` | SWIR2 | 20 m → 10 m |

> **Observações automáticas do pipeline:**
> 1. Caso o arquivo GeoTIFF contenha descrições de bandas nos metadados (ex.: exportado na ordem crescente `B2, B3, B4, B8, B11, B12`), `src/inference.py` reordena automaticamente os canais para `(B4, B3, B2, B8, B11, B12)`.
> 2. Imagens exportadas com a pilha de **8 bandas do projeto** (`B4, B3, B2, B8, B5, B1, B11, B12`) também são compatíveis automaticamente.

---

## 2. Script Pronto para Baixar as Imagens no Google Earth Engine

1. Acesse [code.earthengine.google.com](https://code.earthengine.google.com/).
2. Use a ferramenta de desenho para criar um polígono (`geometry`) envolvendo o reservatório desejado.
3. Cole o script abaixo no editor, ajuste `dataInicio`, `dataFim` e `nomeArquivo`, clique em **Run** e, na aba **Tasks**, confirme a exportação para o Google Drive:

```javascript
// === EXPORTAÇÃO SENTINEL-2 L2A (SWIR-6, 10 m) ===
var roi = geometry;
var dataInicio = '2024-05-01';
var dataFim    = '2024-10-31';
var nomeArquivo = 'meu_reservatorio_s2';

var s2 = ee.ImageCollection('COPERNICUS/S2_SR_HARMONIZED')
  .filterBounds(roi)
  .filterDate(dataInicio, dataFim)
  .filter(ee.Filter.lt('CLOUDY_PIXEL_PERCENTAGE', 10))
  .sort('CLOUDY_PIXEL_PERCENTAGE');

var imagem = ee.Image(s2.first())
  .select(['B4', 'B3', 'B2', 'B8', 'B11', 'B12'])
  .clip(roi)
  .toUint16();

Map.centerObject(roi, 12);
Map.addLayer(imagem, {bands: ['B4', 'B3', 'B2'], min: 0, max: 3000}, 'Sentinel-2 RGB');

Export.image.toDrive({
  image: imagem,
  description: nomeArquivo,
  folder: 'entrada_usuario',
  fileNamePrefix: nomeArquivo,
  region: roi,
  scale: 10,
  maxPixels: 1e13,
  fileFormat: 'GeoTIFF'
});
```

---

## 3. Como Rodar o Notebook do Usuário (`10_inferencia_usuario_externo.ipynb`)

1. Abra [notebooks/10_inferencia_usuario_externo.ipynb](../notebooks/10_inferencia_usuario_externo.ipynb) no Google Colab (recomendado habilitar GPU T4 em *Ambiente de execução → Alterar o tipo de ambiente de execução*).
2. Na **Seção 1 (Parâmetros do Usuário)**, configure:
   - **`MODELO`:** escolha `attention_unet` (padrão) ou `unet`.
   - **`ORIGEM_IMAGENS`:**
     - **`Google Drive (pasta)`:** coloque seus arquivos `.tif` em `PASTA_ENTRADA_DRIVE` (ex.: `/content/drive/MyDrive/DETECCAO BORDA/entrada_usuario`) e defina `PASTA_SAIDA_DRIVE`.
     - **`Upload direto do computador`:** na Seção 3 abrirá um botão para selecionar e enviar os `.tif` diretamente do seu computador.
   - **`MODO_FILTRO`:**
     - `reservatorio_principal`: mantém o corpo hídrico principal e braços conectados/secundários com pelo menos `10%` da maior lâmina (e `>= AREA_MINIMA_HA`), eliminando pequenas poças vicinais.
     - `todos_corpos_dagua`: mantém todos os corpos d'água com área `>= AREA_MINIMA_HA`.
   - **`BAIXAR_ZIP_AO_FINAL`:** marcado (`True`), compacta todos os resultados em `bordas_sentinel2_resultados.zip` e inicia o download no navegador.
3. Clique em **Ambiente de execução → Executar tudo**.

---

## 4. Produtos Gerados

Para cada arquivo `<nome>.tif` processado, o pipeline cria na pasta de saída:

- **`<nome>_borda.gpkg`** (GeoPackage pronto para abrir no QGIS ou ArcGIS):
  - Polígonos vetoriais georreferenciados com reparo topológico automático e preservação integral de ilhas internas (anéis negativos).
  - Colunas da tabela de atributos: `id_imagem`, `modelo`, `utm_epsg`, `area_m2`, `area_km2`, `perimetro_m` e `perimetro_km` (calculadas na zona UTM local WGS84).
- **`resumo_bordas.csv`**:
  - Tabela consolidada em lote listando `arquivo`, `status` (`OK`, `SEM_AGUA` ou `ERRO: ...`), dimensões em pixels, número de polígonos, área total (`area_m2`, `area_km2`), perímetro total (`perimetro_m`, `perimetro_km`), zona `utm_epsg`, `tempo_s` e nome do `.gpkg` gerado.

---

## 5. Escolha entre `Attention U-Net` e `U-Net`

- **`attention_unet` (`modelo_artigo_attention_unet_swir.h5`, padrão):** indicada especialmente para imagens externas fora da região ou bioma de calibração, pois os portões de atenção suprimem respostas ruidosas de sombras topográficas, florestas ciliares e áreas urbanas.
- **`unet` (`modelo_artigo_unet_swir.h5`):** alternativa equivalente dentro do domínio de treino, validada na escala regional de Sobradinho com baixa latência de inferência.

---

## 6. Preparação Prévia pelo Pesquisador (antes de distribuir)

Antes de compartilhar o projeto com usuários externos, execute uma única vez o notebook [notebooks/11_treinar_salvar_modelos_finais.ipynb](../notebooks/11_treinar_salvar_modelos_finais.ipynb) em GPU no Google Colab para treinar e gravar em `models/` os dois arquivos finais nos 36 reservatórios de *benchmark*:

- `models/modelo_artigo_attention_unet_swir.h5`
- `models/modelo_artigo_unet_swir.h5`

Opcionalmente, você pode hospedar os dois arquivos `.h5` em um *GitHub Release* ou *Zenodo* e informar a URL no campo `URL_PESOS_OPCIONAL` do Notebook 10 para usuários que executarem sem a pasta completa no Drive.
