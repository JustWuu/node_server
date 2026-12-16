// VM 監看小程式的輔助程式，由 agent/build.mjs 以 Windows 內建的 csc.exe 編譯成 vm-helper.exe
// 以 PowerShell 擷取螢幕會被 Defender（AMSI）判定為惡意腳本，因此截圖與 DPAPI 加解密改用編譯的程式
// vm-helper screenshot <輸出.jpg>：擷取整個螢幕存成 JPEG（寬度最大 1280），輸出 32x18 灰階值（base64）
// vm-helper protect | unprotect：從 stdin 讀入內容，以目前 Windows 使用者的 DPAPI 加密（輸出 base64）或解密
using System;
using System.Drawing;
using System.Drawing.Drawing2D;
using System.Drawing.Imaging;
using System.Linq;
using System.Runtime.InteropServices;
using System.Security.Cryptography;
using System.Text;
using System.Windows.Forms;

static class Program
{
    [DllImport("user32.dll")]
    static extern bool SetProcessDPIAware();

    static int Main(string[] args)
    {
        Console.InputEncoding = Encoding.UTF8;
        Console.OutputEncoding = Encoding.UTF8;
        try
        {
            switch (args.Length > 0 ? args[0] : "")
            {
                case "screenshot":
                    Console.Write(Screenshot(args[1]));
                    return 0;
                case "protect":
                    Console.Write(Convert.ToBase64String(ProtectedData.Protect(
                        Encoding.UTF8.GetBytes(Console.In.ReadToEnd()), null,
                        DataProtectionScope.CurrentUser)));
                    return 0;
                case "unprotect":
                    Console.Write(Encoding.UTF8.GetString(ProtectedData.Unprotect(
                        Convert.FromBase64String(Console.In.ReadToEnd().Trim()), null,
                        DataProtectionScope.CurrentUser)));
                    return 0;
                default:
                    Console.Error.WriteLine("用法：vm-helper screenshot <輸出.jpg> | protect | unprotect");
                    return 2;
            }
        }
        catch (Exception e)
        {
            Console.Error.WriteLine(e.Message);
            return 1;
        }
    }

    static string Screenshot(string outPath)
    {
        // 螢幕有縮放時才能截到完整畫面
        SetProcessDPIAware();
        Rectangle bounds = SystemInformation.VirtualScreen;
        using (Bitmap screen = new Bitmap(bounds.Width, bounds.Height))
        {
            using (Graphics g = Graphics.FromImage(screen))
            {
                // 畫面鎖定或遠端桌面最小化、斷線時會失敗
                g.CopyFromScreen(bounds.Left, bounds.Top, 0, 0, screen.Size);
            }
            int width = Math.Min(bounds.Width, 1280);
            int height = bounds.Height * width / bounds.Width;
            using (Bitmap image = Resize(screen, width, height))
            {
                ImageCodecInfo jpeg = ImageCodecInfo.GetImageEncoders().First(c => c.MimeType == "image/jpeg");
                EncoderParameters parameters = new EncoderParameters(1);
                parameters.Param[0] = new EncoderParameter(System.Drawing.Imaging.Encoder.Quality, 80L);
                image.Save(outPath, jpeg, parameters);

                // 縮成 32x18 灰階，供 bot 計算與上次截圖的差異
                byte[] signature = new byte[32 * 18];
                using (Bitmap small = Resize(image, 32, 18))
                {
                    for (int y = 0; y < 18; y++)
                    {
                        for (int x = 0; x < 32; x++)
                        {
                            Color p = small.GetPixel(x, y);
                            signature[y * 32 + x] = (byte)Math.Round(0.299 * p.R + 0.587 * p.G + 0.114 * p.B);
                        }
                    }
                }
                return Convert.ToBase64String(signature);
            }
        }
    }

    static Bitmap Resize(Image source, int width, int height)
    {
        Bitmap result = new Bitmap(width, height);
        using (Graphics g = Graphics.FromImage(result))
        {
            g.InterpolationMode = InterpolationMode.HighQualityBicubic;
            g.DrawImage(source, 0, 0, width, height);
        }
        return result;
    }
}
