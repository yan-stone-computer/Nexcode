param(
  [string]$Title = "Nexcore Ctrl Live Test",
  [int]$TimeoutSeconds = 60,
  [string]$StatePath = ""
)

Add-Type -AssemblyName System.Windows.Forms
Add-Type -AssemblyName System.Drawing

$form = New-Object System.Windows.Forms.Form
$form.Text = $Title
$form.Width = 760
$form.Height = 440
$form.StartPosition = "CenterScreen"
$form.MinimizeBox = $false
$form.MaximizeBox = $true
$form.Add_Shown({
  # 自动启动的后台进程受 Windows 前台锁定限制；模拟真实用户已经打开并置于前台的窗口。
  $form.TopMost = $true
  $form.Activate()
  $form.BringToFront()
  $form.TopMost = $false
})

$label = New-Object System.Windows.Forms.Label
$label.Text = "Computer Ctrl live verification target"
$label.Dock = "Top"
$label.Height = 36
$label.TextAlign = "MiddleLeft"

$textBox = New-Object System.Windows.Forms.TextBox
$textBox.Name = "NexcoreTestInput"
$textBox.AccessibleName = "NexcoreTestInput"
$textBox.Multiline = $true
$textBox.ScrollBars = "Vertical"
$textBox.Dock = "Fill"

$visualButton = New-Object System.Windows.Forms.Button
$visualButton.Name = "NexcoreVisualButton"
$visualButton.AccessibleName = "NexcoreVisualButton"
$visualButton.Text = "Run visual click"
$visualButton.Dock = "Bottom"
$visualButton.Height = 48
$visualButton.Add_Click({
  $resultLabel.Text = "Visual click passed"
  $textBox.Text = "Visual click passed"
})

$resultLabel = New-Object System.Windows.Forms.Label
$resultLabel.Name = "NexcoreVisualResult"
$resultLabel.AccessibleName = "NexcoreVisualResult"
$resultLabel.Text = "Visual target pending"
$resultLabel.Dock = "Bottom"
$resultLabel.Height = 36
$resultLabel.TextAlign = "MiddleLeft"

if ($StatePath) {
  # Export only this fixture's state for the test's final readback.
  $textBox.Add_TextChanged({
    $state = @{ clickResult = $resultLabel.Text; input = $textBox.Text } | ConvertTo-Json -Compress
    [System.IO.File]::WriteAllText($StatePath, $state)
  })
}

$form.Controls.Add($textBox)
$form.Controls.Add($resultLabel)
$form.Controls.Add($visualButton)
$form.Controls.Add($label)

$timer = New-Object System.Windows.Forms.Timer
$timer.Interval = [Math]::Max(1, $TimeoutSeconds) * 1000
$timer.Add_Tick({
  $timer.Stop()
  $form.Close()
})
$timer.Start()

# Shown 阶段仍可能被父进程的前台锁覆盖；事件循环启动后再激活一次。
$activationTimer = New-Object System.Windows.Forms.Timer
$activationTimer.Interval = 300
$activationTimer.Add_Tick({
  $activationTimer.Stop()
  $form.TopMost = $true
  $form.Activate()
  $form.BringToFront()
  $form.TopMost = $false
  $textBox.Focus()
})
$activationTimer.Start()

[void]$form.ShowDialog()
