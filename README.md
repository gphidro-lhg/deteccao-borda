# Delimitação Automática de Bordas de Reservatórios em Imagens Sentinel-2

**Aplicação WebGIS:** https://gphidro-lhg.github.io/deteccao-borda/

Aplicação web estática para extração automática da linha de margem de reservatórios superficiais a partir de imagens multiespectrais **Sentinel-2 MSI Nível 2A (10 m)** por aprendizado profundo (*Attention U-Net* e *U-Net*). Todo o fluxo — da consulta e recorte de cenas orbitais em nuvem à inferência por redes convolucionais e vetorização topológica — é executado localmente no navegador via WebAssembly (`onnxruntime-web`), sem necessidade de servidor dedicado, conta em plataformas externas ou envio dos dados do usuário.

---

## Funcionalidades Principais

- **Busca e download direto Sentinel-2 L2A por polígono:** aceita arquivos `.kml`, `.kmz` ou `.geojson` (WGS84), consulta o catálogo público STAC *Element84 Earth Search* (`sentinel-2-l2a` / AWS Open Data) por intervalo de datas e cobertura máxima de nuvens, e baixa apenas as janelas espaciais necessárias das 6 bandas do modelo (*Cloud-Optimized GeoTIFFs*) em paralelo.
- **Cobertura multi-*tile* MGRS e subdivisão automática:** identifica todos os *tiles* MGRS que intersectam a área de estudo, calcula a cobertura real sobre a geometria do polígono, seleciona automaticamente o conjunto mínimo de cenas para cobrir 100% da área e divide cenas extensas (> 25 Mpx) em blocos georreferenciados alinhados à grade de 10 m/20 m, descartando quadrantes vazios.
- **Importação de GeoTIFFs locais:** suporta arquivos `.tif` / `.tiff` locais de 6 bandas (`B4, B3, B2, B8, B11, B12`) ou 8 bandas, com reordenação automática pelos metadados `GDAL_METADATA` e detecção automática de escala radiométrica (`0–10000` ou `0–1`).
- **Inferência multiespectral e pós-processamento cartográfico:** predição por janela deslizante `64 × 64` pixels com passo configurável (`32`, `48` ou `64` px), descarte automático de blocos *nodata*, filtragem morfológica *close+open* `3 × 3`, seleção de componentes conectados e vetorização exata com preservação de ilhas internas como anéis negativos.
- **Produtos prontos para SIG:** exporta pacote `.zip` contendo os contornos vetoriais `<nome>_borda.geojson` em `EPSG:4326` (compatíveis com QGIS, ArcGIS e GeoPandas) e a planilha consolidada `resumo_bordas.csv` com área (`m²` e `km²`) e perímetro (`m` e `km`) projetados na respectiva zona UTM local (WGS84).

---

## Modelos e Composição Espectral (`SWIR-6`, 10 m)

Ambos os modelos operam sobre reflectância de superfície Sentinel-2 Nível 2A harmonizada na grade espacial de **10 metros**:

| Ordem | Banda Sentinel-2 | Região Espectral | Resolução Nativa |
|---:|---|---|---|
| 1 | `B4` | Red | 10 m |
| 2 | `B3` | Green | 10 m |
| 3 | `B2` | Blue | 10 m |
| 4 | `B8` | NIR | 10 m |
| 5 | `B11` | SWIR 1 | 20 m (reamostrada para 10 m) |
| 6 | `B12` | SWIR 2 | 20 m (reamostrada para 10 m) |

- **Attention U-Net (`attention_unet_swir6.onnx`) — Recomendado:** incorpora portões de atenção espacial nas conexões de atalho para suprimir respostas espúrias de tecido urbano, sombras topográficas e vegetação ciliar densa, apresentando a maior resiliência fora do bioma de treinamento.
- **U-Net (`unet_swir6.onnx`):** arquitetura codificador–decodificador simétrica mais leve na inferência em CPU, validada em escala regional sobre o reservatório de Sobradinho.

---

## Síntese da Validação Científica

As arquiteturas disponibilizadas foram calibradas e avaliadas sobre **36 reservatórios brasileiros** distribuídos em três biomas contrastantes — Caatinga (*n* = 16), Cerrado (*n* = 10) e Mata Atlântica (*n* = 10), somando 437,51 km² de espelho d'água e 2.247,88 km de perímetro fotointerpretado — sob validação cruzada estratificada e agrupada sem vazamento espacial (`StratifiedGroupKFold`, 5 *folds*), além de validação externa independente no reservatório de **Sobradinho** (BA, 618,45 km²).

| Método | IoU Média ± DP | IoU Mediana | MCC | ASSD Med. (m) | HD95 Med. (m) | BF1@10m | Viés ΔÁrea Med. | \|ΔPerím\| Med. |
|---|---:|---:|---:|---:|---:|---:|---:|---:|
| **Attention U-Net (SWIR-6)** | **0,934 ± 0,064** | 0,952 | **0,958** | 16,6 | **45,9** | 0,820 | **−0,10%** | **6,72%** |
| **U-Net (SWIR-6)** | 0,933 ± 0,063 | **0,955** | **0,958** | 18,7 | 74,4 | **0,831** | +0,30% | 7,39% |
| DeepLabV3+ (SWIR-6) | 0,933 ± 0,062 | 0,953 | **0,958** | **16,5** | 50,0 | 0,818 | −0,46% | 7,28% |
| Random Forest (SWIR-6) | 0,925 ± 0,067 | 0,943 | 0,952 | 21,8 | 60,8 | 0,780 | +2,87% | 14,56% |
| NDWI + Otsu | 0,884 ± 0,078 | 0,903 | 0,925 | 26,2 | 122,5 | 0,584 | −6,08% | 13,38% |
| AWEIsh + Otsu | 0,865 ± 0,125 | 0,897 | 0,912 | 71,1 | 764,4 | 0,619 | +6,58% | 20,56% |
| MNDWI + Otsu | 0,841 ± 0,119 | 0,881 | 0,888 | 42,3 | 217,6 | 0,449 | −5,68% | 15,96% |

- **Transferência *zero-shot* interbioma** (treino restrito à Caatinga e teste direto no Cerrado e Mata Atlântica, *n* = 20): a **Attention U-Net** atingiu IoU médio de **0,935** (0,927 na Mata Atlântica, contra 0,864 da U-Net e 0,537 do DeepLabV3+).
- **Estudo de caso externo em Sobradinho** (cena `4.120 × 4.120` px, 618,45 km²): a **U-Net (SWIR-6)** obteve **IoU = 0,9875**, **F1 = 0,9937**, **ASSD = 33,04 m** e desvio líquido de área de **+0,244%**.

---

## Como Utilizar

1. Acesse https://gphidro-lhg.github.io/deteccao-borda/.
2. Em **1. Entrada de Imagens**:
   - **Para baixar direto do Sentinel-2:** envie o polígono da área de estudo (`.kml`, `.kmz` ou `.geojson`), defina o período e a cobertura máxima de nuvens, clique em **Buscar Cenas Sentinel-2**, use **Selecionar cobertura completa** (ou escolha cenas individuais) e clique em **Baixar e Importar Selecionadas**. Os GeoTIFFs recortados são salvos no computador e adicionados automaticamente à fila.
   - **Para usar imagens próprias:** alterne para **Importar GeoTIFF (.tif)** e selecione seus arquivos Sentinel-2 L2A.
3. Em **2. Fila, Modelo e Execução**, escolha o modelo (**Attention U-Net** ou **U-Net**), o modo de sobreposição de janelas e, se necessário, ajuste o filtro espacial nas opções avançadas.
4. Clique em **Gerar Bordas (.geojson + .csv)** e baixe o arquivo `.zip` final com os polígonos vetorizados e a tabela resumo.

---

## Estrutura do Repositório

```text
.
├── index.html                        # Interface WebGIS e resumo técnico do estudo
├── style.css                         # Folha de estilos da aplicação
├── sentinel.js                       # Busca STAC, cobertura multi-tile, download paralelo COG e encoder GeoTIFF
├── app.js                            # Inferência ONNX WebAssembly, pós-processamento, vetorização e métricas UTM
├── models/
│   ├── attention_unet_swir6.onnx     # Modelo Attention U-Net (6 bandas, 10 m)
│   └── unet_swir6.onnx               # Modelo U-Net (6 bandas, 10 m)
└── .nojekyll                         # Publicação estática direta no GitHub Pages
```

## Execução Local

Por utilizar WebAssembly e requisições `fetch` para carregar os pesos `.onnx`, a página deve ser aberta via servidor HTTP local (e não diretamente via protocolo `file://`):

```bash
python -m http.server 8000
```

Em seguida, acesse `http://localhost:8000` no navegador.

---

## Autoria e Direitos

**GPHIDRO** · © 2026. All rights reserved.
