param(
    [Parameter(Mandatory)][string]$Project,
    [string]$Entry = 'dist/index.js'
)
$ErrorActionPreference = 'Stop'
$entryPath = (Resolve-Path -LiteralPath $Entry).Path
$scope = 'procurement-receipt'
Push-Location -LiteralPath $Project
try {
    $expected = node $entryPath inventory read expected $scope --json | ConvertFrom-Json
    if ($LASTEXITCODE -ne 0) { throw '未读到固定的应验清单' }
    $checks = @(
        @{ id = 'H1'; role = '库存'; target_keys = @('S2','S3'); prompt = '物料比例为零、库存设置 10% 时，累计 110 和 111 件如何处理'; expected = '回退库存设置。普通角色 110 通过，111 触发数量异常' }
        @{ id = 'H2'; role = '财务'; target_keys = @('F1','F2'); prompt = '收货、超额开票与内部供应商使用何种例外'; expected = '库存与财务分别使用各自角色，内部供应商的共用校验例外限于金额' }
        @{ id = 'H3'; role = '采购'; target_keys = @('P1','P3'); prompt = '新增供应商例外并移仓、撤销或到期时，应重新核对哪些范围'; expected = '新旧适用范围分别复核，保留原有待办和角色差异' }
    )
    foreach ($row in $checks) {
        $row.revision = 1
        $row.domain = 'procure'
        $row.required_clues = $row.target_keys
        $row.prerequisites = @('固定 ERPNext 15.129.0；供应商变更只在隔离政策中比较')
        $row.forbidden_inferences = @('静态分析不能作为实际角色运行结果')
        $row.variants = @()
        $row.model_versions = @{ core = '1.0'; procure = '1.0' }
    }
    $inputPath = Join-Path (Get-Location) '.product-docs/inputs/inventory.json'
    $questionInput = @{ scope = $scope; base_digest = $null; expected_revision = $expected.revision; questions = $checks }
    [IO.File]::WriteAllText($inputPath, ($questionInput | ConvertTo-Json -Depth 8))
    node $entryPath inventory save questions --json | Out-Null
    if ($LASTEXITCODE -ne 0) { throw '未登记保留题，请使用新工作树复现首次盘点' }
    $audit = node $entryPath inventory audit $scope --json | ConvertFrom-Json
    if ($LASTEXITCODE -ne 0) { throw '独立清单对账未完成' }
    if ($audit.coverage.denominator -ne 9 -or $audit.coverage.numerator -ne 8 -or
        $audit.uncovered.Count -ne 1 -or $audit.uncovered[0].key -ne 'P3') {
        throw '盘点与冻结口径不一致'
    }
    $audit | ConvertTo-Json -Depth 16
} finally {
    Pop-Location
}
