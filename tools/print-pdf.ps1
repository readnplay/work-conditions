# PDF를 창 없이 프린터로 보냄 (Windows 기본 PDF 엔진으로 쪽마다 그림으로 바꿔 인쇄)
# 사용: powershell -NoProfile -ExecutionPolicy Bypass -File print-pdf.ps1 -Pdf <파일.pdf> [-Printer <이름>] [-ToFile <출력.pdf>] [-Copies 1]
# -ToFile 은 시험용: 'Microsoft Print to PDF'로 종이 없이 결과 파일만 만듦
param(
  [Parameter(Mandatory = $true)][string]$Pdf,
  [string]$Printer = '',
  [string]$ToFile = '',
  [int]$Copies = 1,
  [int]$Repeat = 1,   # 쪽 묶음을 N번 반복해서 보냄 (A4 100장 = 1쪽 PDF × 100)
  [int]$Dpi = 300,
  [switch]$Color      # 컬러로 뽑을 때만
)
$ErrorActionPreference = 'Stop'
Add-Type -AssemblyName System.Runtime.WindowsRuntime
Add-Type -AssemblyName System.Drawing

$asTaskOp = ([System.WindowsRuntimeSystemExtensions].GetMethods() | Where-Object { $_.Name -eq 'AsTask' -and $_.GetParameters().Count -eq 1 -and $_.GetParameters()[0].ParameterType.Name -eq 'IAsyncOperation`1' })[0]
$asTaskAct = ([System.WindowsRuntimeSystemExtensions].GetMethods() | Where-Object { $_.Name -eq 'AsTask' -and $_.GetParameters().Count -eq 1 -and $_.GetParameters()[0].ParameterType.Name -eq 'IAsyncAction' })[0]
function Wait-Op($op, [Type]$t) { $task = $asTaskOp.MakeGenericMethod($t).Invoke($null, @($op)); $task.Wait(-1) | Out-Null; $task.Result }
function Wait-Act($act) { $task = $asTaskAct.Invoke($null, @($act)); $task.Wait(-1) | Out-Null }

[Windows.Storage.StorageFile, Windows.Storage, ContentType = WindowsRuntime] | Out-Null
[Windows.Data.Pdf.PdfDocument, Windows.Data.Pdf, ContentType = WindowsRuntime] | Out-Null
[Windows.Storage.Streams.InMemoryRandomAccessStream, Windows.Storage.Streams, ContentType = WindowsRuntime] | Out-Null

$file = Wait-Op ([Windows.Storage.StorageFile]::GetFileFromPathAsync((Resolve-Path $Pdf).Path)) ([Windows.Storage.StorageFile])
$doc = Wait-Op ([Windows.Data.Pdf.PdfDocument]::LoadFromFileAsync($file)) ([Windows.Data.Pdf.PdfDocument])

# 쪽마다 그림으로 (A4 210mm → $Dpi)
$images = New-Object System.Collections.Generic.List[System.Drawing.Image]
for ($i = 0; $i -lt $doc.PageCount; $i++) {
  $page = $doc.GetPage($i)
  $opt = New-Object Windows.Data.Pdf.PdfPageRenderOptions
  $opt.DestinationWidth = [uint32][math]::Round($page.Size.Width / 96 * $Dpi)
  $opt.DestinationHeight = [uint32][math]::Round($page.Size.Height / 96 * $Dpi)
  $ras = New-Object Windows.Storage.Streams.InMemoryRandomAccessStream
  Wait-Act ($page.RenderToStreamAsync($ras, $opt))
  $ns = [System.IO.WindowsRuntimeStreamExtensions]::AsStream($ras)
  $ms = New-Object System.IO.MemoryStream
  $ns.CopyTo($ms); $ms.Position = 0
  $images.Add([System.Drawing.Image]::FromStream($ms))
  $page.Dispose()
}

$pd = New-Object System.Drawing.Printing.PrintDocument
$pd.DocumentName = [IO.Path]::GetFileNameWithoutExtension($Pdf)
if ($ToFile) {
  $pd.PrinterSettings.PrinterName = 'Microsoft Print to PDF'
  $pd.PrinterSettings.PrintToFile = $true
  $pd.PrinterSettings.PrintFileName = $ToFile
} elseif ($Printer) {
  $pd.PrinterSettings.PrinterName = $Printer
}
if (-not $pd.PrinterSettings.IsValid) { throw "프린터를 찾을 수 없음: $($pd.PrinterSettings.PrinterName)" }
$pd.PrinterSettings.Copies = [int16][math]::Max(1, $Copies)
$pd.PrinterSettings.Collate = $true
$pd.DefaultPageSettings.Landscape = $false
if (-not $Color) { $pd.DefaultPageSettings.Color = $false }  # 컬러 토너가 없어 흑백 (대표님 12/18, PM 자료)
$a4 = $pd.PrinterSettings.PaperSizes | Where-Object { $_.Kind -eq [System.Drawing.Printing.PaperKind]::A4 } | Select-Object -First 1
if ($a4) { $pd.DefaultPageSettings.PaperSize = $a4 }
$pd.DefaultPageSettings.Margins = New-Object System.Drawing.Printing.Margins(0, 0, 0, 0)
$pd.OriginAtMargins = $false
$pd.PrintController = New-Object System.Drawing.Printing.StandardPrintController  # '인쇄 중' 창 없이

$script:idx = 0
$pd.add_PrintPage({
  param($s, $e)
  $img = $images[$script:idx % $images.Count]
  $g = $e.Graphics
  $g.InterpolationMode = [System.Drawing.Drawing2D.InterpolationMode]::HighQualityBicubic
  # 그래픽 원점은 인쇄 가능 영역 왼쪽 위 → 종이 왼쪽 위로 옮겨 PDF와 같은 자리에 찍음
  $g.TranslateTransform(-$e.PageSettings.HardMarginX, -$e.PageSettings.HardMarginY)
  $b = $e.PageSettings.Bounds  # 1/100 inch, 종이 전체
  $g.DrawImage($img, 0, 0, $b.Width, $b.Height)
  $script:idx++
  $e.HasMorePages = ($script:idx -lt $images.Count * [math]::Max(1, $Repeat))
})
$pd.Print()
foreach ($im in $images) { $im.Dispose() }
Write-Output ("OK pages={0} printer={1}" -f $script:idx, $pd.PrinterSettings.PrinterName)
