param(
    [Parameter(Mandatory)][ValidatePattern('^[a-f0-9]{8}(-[a-f0-9]{4}){3}-[a-f0-9]{12}$')][string]$ThreadId,
    [Parameter(Mandatory)][ValidatePattern('^[a-f0-9]{32}$')][string]$Nonce
)

$ErrorActionPreference = 'Stop'
Add-Type -AssemblyName UIAutomationClient
Add-Type -AssemblyName UIAutomationTypes
Add-Type -AssemblyName Accessibility
Add-Type -ReferencedAssemblies 'Accessibility.dll' -TypeDefinition @'
using System;
using System.Runtime.InteropServices;
using System.Text;
using Accessibility;

public static class CompactDesktop {
    [DllImport("user32.dll")] public static extern IntPtr GetForegroundWindow();
    [DllImport("user32.dll")] public static extern uint GetWindowThreadProcessId(IntPtr window, out int process);
    [DllImport("kernel32.dll", CharSet = CharSet.Unicode)]
    public static extern int GetPackageFamilyName(IntPtr process, ref uint length, StringBuilder name);
    [DllImport("user32.dll")] static extern IntPtr GetAncestor(IntPtr window, uint flags);
    [StructLayout(LayoutKind.Sequential)] struct GuiThreadInfo {
        public int size, flags;
        public IntPtr active, focus, capture, menu, move, caret;
        public int left, top, right, bottom;
    }
    [DllImport("user32.dll")] static extern bool GetGUIThreadInfo(uint id, ref GuiThreadInfo info);
    [DllImport("user32.dll", CharSet = CharSet.Unicode)] static extern IntPtr SendMessageTimeout(
        IntPtr window, uint message, UIntPtr wParam, IntPtr lParam, uint flags, uint timeout, out UIntPtr result);
    public static bool TypeChar(IntPtr owner, char text) {
        int pid;
        uint thread = GetWindowThreadProcessId(owner, out pid);
        GuiThreadInfo gui = new GuiThreadInfo();
        gui.size = Marshal.SizeOf(gui);
        if (!GetGUIThreadInfo(thread, ref gui) || gui.focus == IntPtr.Zero ||
            GetAncestor(gui.focus, 2) != owner || GetForegroundWindow() != owner) return false;
        UIntPtr result;
        return SendMessageTimeout(gui.focus, 0x0102, new UIntPtr(text), new IntPtr(1), 2, 350, out result) != IntPtr.Zero;
    }
    [DllImport("oleacc.dll")] static extern int WindowFromAccessibleObject(IAccessible obj, out IntPtr window);
    [StructLayout(LayoutKind.Sequential)] struct Point { public int x, y; }
    [DllImport("oleacc.dll")] static extern int AccessibleObjectFromPoint(Point point, out IAccessible obj,
        [MarshalAs(UnmanagedType.Struct)] out object child);

    // A Chromium list option may expose its default click through MSAA alone.
    public static bool InvokeOption(IntPtr owner, int x, int y, string name) {
        IAccessible obj; object child;
        if (AccessibleObjectFromPoint(new Point { x = x, y = y }, out obj, out child) != 0) return false;
        for (int i = 0; i < 6 && obj != null; ++i) {
            IntPtr target;
            if (obj.get_accName(child) == name && Convert.ToInt32(obj.get_accRole(child)) == 34 &&
                WindowFromAccessibleObject(obj, out target) == 0 && GetAncestor(target, 2) == owner &&
                owner == GetForegroundWindow() && !String.IsNullOrEmpty(obj.get_accDefaultAction(child))) {
                obj.accDoDefaultAction(child);
                return true;
            }
            if (Convert.ToInt32(child) == 0) obj = obj.accParent as IAccessible;
            child = 0;
        }
        return false;
    }
}
'@

$descendants = [Windows.Automation.TreeScope]::Descendants
$elementType = [Windows.Automation.AutomationElement]
$controlType = [Windows.Automation.ControlType]
$valuePattern = [Windows.Automation.ValuePattern]::Pattern
$markerName = "Codex Context request $ThreadId $Nonce"
$markerCondition = [Windows.Automation.AndCondition]::new(
    [Windows.Automation.PropertyCondition]::new($elementType::NameProperty, $markerName),
    [Windows.Automation.PropertyCondition]::new($elementType::ControlTypeProperty, $controlType::Image))
$composerCondition = [Windows.Automation.PropertyCondition]::new($elementType::ClassNameProperty, 'ProseMirror')
$listCondition = [Windows.Automation.PropertyCondition]::new($elementType::ControlTypeProperty, $controlType::List)
$optionCondition = [Windows.Automation.PropertyCondition]::new($elementType::ControlTypeProperty, $controlType::ListItem)

function Test-Visible($Element) {
    $r = $Element.Current.BoundingRectangle
    return !$Element.Current.IsOffscreen -and !$r.IsEmpty -and $r.Width -gt 0 -and $r.Height -gt 0
}

function Get-BoundMarker {
    if ([CompactDesktop]::GetForegroundWindow() -ne $window) { return }
    $markers = @($root.FindAll($descendants, $markerCondition) | Where-Object { Test-Visible $_ })
    if ($markers.Count -eq 1) { return $markers[0] }
}

function Test-Binding {
    return [CompactDesktop]::GetForegroundWindow() -eq $window -and
        $marker.Current.Name -ceq $markerName -and (Test-Visible $marker)
}

function Get-NativeDocument($Element) {
    $walker = [Windows.Automation.TreeWalker]::ControlViewWalker
    for ($parent = $walker.GetParent($Element); $parent; $parent = $walker.GetParent($parent)) {
        if ($parent.Current.ControlType -eq $controlType::Document) {
            $value = $null
            if ($parent.TryGetCurrentPattern($valuePattern, [ref]$value) -and
                $value.Current.Value -match '^app://-/index\.html([?#].*)?$') { return $parent }
            break
        }
    }
}

function Get-CompactOption {
    foreach ($list in $root.FindAll($descendants, $listCondition)) {
        if ($list.Current.Name -notmatch '^(Slash commands|斜杠命令|正斜線指令|斜線指令)$' -or !(Test-Visible $list)) { continue }
        $doc = Get-NativeDocument $list
        if (!$doc -or ![Windows.Automation.Automation]::Compare($doc, $composerDoc)) { continue }
        $options = @($list.FindAll($descendants, $optionCondition) | Where-Object {
            $_.Current.IsEnabled -and (Test-Visible $_) -and
            $_.Current.Name -match '^(Compact\s*Compact this chat[\x27\u2019]s context|压缩\s*压缩此聊天的上下文|壓縮\s*壓縮此對話的上下文|精簡\s*(壓縮此對話的上下文|精簡此對話的脈絡))([\s(（].*)?$'
        })
        if ($options.Count -eq 1) { return $options[0] }
    }
}

function Start-Compact {
    $window = [CompactDesktop]::GetForegroundWindow()
    $ownerId = 0
    [void][CompactDesktop]::GetWindowThreadProcessId($window, [ref]$ownerId)
    $owner = Get-Process -Id $ownerId
    try {
        if ($owner.ProcessName -notin 'ChatGPT', 'Codex') { return 'background' }
        [uint32]$length = 256
        $package = [Text.StringBuilder]::new(256)
        if ([CompactDesktop]::GetPackageFamilyName($owner.Handle, [ref]$length, $package) -ne 0 -or
            $package.ToString() -cne 'OpenAI.Codex_2p2nqsd0c76g0') { return 'unavailable' }
    } finally { $owner.Dispose() }
    $root = $elementType::FromHandle($window)
    $marker = Get-BoundMarker
    if (!$marker) { return 'background' }

    # An embedded editor belongs to a separate accessibility document.
    $composers = @($root.FindAll($descendants, $composerCondition) | Where-Object {
        (Test-Visible $_) -and (Get-NativeDocument $_)
    })
    if ($composers.Count -ne 1) { return 'unavailable' }
    $composer = $composers[0]
    $composerDoc = Get-NativeDocument $composer
    $value = $null
    if (!$composer.TryGetCurrentPattern($valuePattern, [ref]$value) -or $value.Current.IsReadOnly) { return 'unavailable' }
    if ($value.Current.Value.Length -gt 0) { return 'draft' }

    $typed = ''
    $invoking = $false
    try {
        $composer.SetFocus()
        if (!(Test-Binding) -or !$composer.Current.HasKeyboardFocus) { return 'background' }
        if ($value.Current.Value.Length -gt 0) { return 'draft' }
        # Native character input advances the ProseMirror caret and opens slash suggestions.
        foreach ($char in '/compact'.ToCharArray()) {
            if (!(Test-Binding) -or !$composer.Current.HasKeyboardFocus) { return 'background' }
            if (![CompactDesktop]::TypeChar($window, $char)) { return 'unavailable' }
            $typed += $char
        }
        $timer = [Diagnostics.Stopwatch]::StartNew()
        do {
            if (!(Test-Binding)) { return 'background' }
            $option = Get-CompactOption
            if ($option) { break }
            Start-Sleep -Milliseconds 90
        } while ($timer.ElapsedMilliseconds -lt 1800)
        if (!$option) { return 'unavailable' }
        $currentMarker = Get-BoundMarker
        if (!$currentMarker -or ![Windows.Automation.Automation]::Compare($currentMarker, $marker) -or
            !(Test-Binding) -or $value.Current.Value -cne '/compact') { return 'background' }
        $invoke = $null
        $invoking = $true
        if ($option.TryGetCurrentPattern([Windows.Automation.InvokePattern]::Pattern, [ref]$invoke)) {
            $invoke.Invoke()
        } else {
            $r = $option.Current.BoundingRectangle
            if (![CompactDesktop]::InvokeOption($window, [int]($r.X + $r.Width / 2),
                [int]($r.Y + $r.Height / 2), $option.Current.Name)) {
                $invoking = $false
                return 'unavailable'
            }
        }
        return 'started'
    } catch {
        if ($invoking) { return 'uncertain' }
        return 'unavailable'
    } finally {
        # Restore only the exact text written into the originally empty, still-bound composer.
        if ($typed -and !$invoking -and (Test-Binding) -and $value.Current.Value -ceq $typed) {
            $value.SetValue('')
        }
    }
}

try { Start-Compact } catch { 'unavailable' }
