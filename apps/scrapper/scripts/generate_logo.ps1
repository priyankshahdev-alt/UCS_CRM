param(
  [string]$Root = (Resolve-Path "$PSScriptRoot\..").Path
)

Add-Type -AssemblyName System.Drawing

function New-ScraperPayLogo([int]$size, [string]$path) {
  $bmp = New-Object System.Drawing.Bitmap($size, $size)
  $g = [System.Drawing.Graphics]::FromImage($bmp)
  $g.SmoothingMode = [System.Drawing.Drawing2D.SmoothingMode]::AntiAlias
  $g.TextRenderingHint = [System.Drawing.Text.TextRenderingHint]::AntiAliasGridFit
  $g.Clear([System.Drawing.Color]::Transparent)

  $radius = [int]($size * 0.23)
  $gp = New-Object System.Drawing.Drawing2D.GraphicsPath
  $gp.AddArc(0, 0, $radius * 2, $radius * 2, 180, 90)
  $gp.AddArc($size - $radius * 2, 0, $radius * 2, $radius * 2, 270, 90)
  $gp.AddArc($size - $radius * 2, $size - $radius * 2, $radius * 2, $radius * 2, 0, 90)
  $gp.AddArc(0, $size - $radius * 2, $radius * 2, $radius * 2, 90, 90)
  $gp.CloseFigure()

  $bg = New-Object System.Drawing.SolidBrush([System.Drawing.ColorTranslator]::FromHtml('#0B1410'))
  $g.FillPath($bg, $gp)

  $fontSize = [float]($size * 0.38)
  $font = New-Object System.Drawing.Font('Arial', $fontSize, [System.Drawing.FontStyle]::Bold, [System.Drawing.GraphicsUnit]::Pixel)
  $sBrush = New-Object System.Drawing.SolidBrush([System.Drawing.ColorTranslator]::FromHtml('#F4F1E8'))
  $pBrush = New-Object System.Drawing.SolidBrush([System.Drawing.ColorTranslator]::FromHtml('#B8F25A'))

  $sSize = $g.MeasureString('S', $font)
  $pSize = $g.MeasureString('P', $font)
  $gap = [float]($size * 0.015)
  $total = [float]$sSize.Width + [float]$pSize.Width - $gap
  $x = [float](($size - $total) / 2.0)
  $y = [float](($size - $sSize.Height) / 2.0)

  $g.DrawString('S', $font, $sBrush, $x, $y)
  $g.DrawString('P', $font, $pBrush, ($x + $sSize.Width - $gap), $y)

  $lineW = [int]($size * 0.20)
  $lineH = [Math]::Max(2, [int]($size * 0.025))
  $lineX = [int](($size - $lineW) / 2)
  $lineY = [int]($size * 0.76)
  $g.FillRectangle($pBrush, $lineX, $lineY, $lineW, $lineH)

  $bmp.Save($path, [System.Drawing.Imaging.ImageFormat]::Png)
  $g.Dispose()
  $bmp.Dispose()
}

New-Item -ItemType Directory -Force (Join-Path $Root 'assets') | Out-Null
New-ScraperPayLogo 512 (Join-Path $Root 'assets\scraper_pay_logo.png')
New-ScraperPayLogo 512 (Join-Path $Root 'assets\scraper_pay_logo_512.png')

$sizes = @{
  'mipmap-mdpi' = 48
  'mipmap-hdpi' = 72
  'mipmap-xhdpi' = 96
  'mipmap-xxhdpi' = 144
  'mipmap-xxxhdpi' = 192
}

foreach ($name in $sizes.Keys) {
  $dir = Join-Path $Root "android\app\src\main\res\$name"
  New-Item -ItemType Directory -Force $dir | Out-Null
  New-ScraperPayLogo $sizes[$name] (Join-Path $dir 'ic_launcher.png')
}

Write-Host 'Scraper Pay logo generated.'
