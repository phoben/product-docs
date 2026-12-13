param(
    [Parameter(Mandatory = $true)][string]$Deck,
    [Parameter(Mandatory = $true)][string]$Output
)
$ErrorActionPreference = 'Stop'
$deckPath = (Resolve-Path -LiteralPath $Deck).Path
$out = (New-Item -ItemType Directory -Path $Output -Force).FullName
$app = New-Object -ComObject KWPP.Application
$presentation = $null
try {
    $presentation = $app.Presentations.Open($deckPath, -1, 0, 0)
    $pages = foreach ($slide in $presentation.Slides) {
        $file = Join-Path $out ('slide-{0:D2}.png' -f $slide.SlideIndex)
        $slide.Export($file, 'PNG', 1600, 900)
        $texts = @($slide.Shapes | Where-Object { $_.HasTextFrame -ne 0 -and $_.TextFrame.HasText -ne 0 } |
            ForEach-Object { $_.TextFrame.TextRange.Text })
        $notes = @($slide.NotesPage.Shapes | Where-Object { $_.HasTextFrame -ne 0 -and $_.TextFrame.HasText -ne 0 } |
            ForEach-Object { $_.TextFrame.TextRange.Text })
        [pscustomobject]@{
            page = $slide.SlideIndex
            hidden = $slide.SlideShowTransition.Hidden -ne 0
            native_text = $texts
            notes = $notes
            image_sha256 = (Get-FileHash -LiteralPath $file -Algorithm SHA256).Hash.ToLowerInvariant()
        }
    }
    [pscustomobject]@{ renderer = 'WPS 演示'; version = $app.Version; pages = @($pages) } | ConvertTo-Json -Depth 6
} finally {
    if ($null -ne $presentation) {
        $presentation.Close()
        [void][Runtime.InteropServices.Marshal]::ReleaseComObject($presentation)
    }
    [void][Runtime.InteropServices.Marshal]::ReleaseComObject($app)
}
