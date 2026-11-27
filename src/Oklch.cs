using System.Globalization;
using System.Text.RegularExpressions;

namespace CodexNext;

static class Oklch
{
    // OKLCH is the authored format; Windows Forms receives sRGB at the drawing boundary.
    // Conversion reference: https://www.w3.org/TR/css-color-4/#color-conversion-code
    internal static Color Parse(string value)
    {
        var match=Regex.Match(value,@"^oklch\(([\d.]+)(%)?\s+([\d.]+)\s+([\d.]+)\)$");
        if(!match.Success) throw new FormatException("Expected an oklch color");
        var l=double.Parse(match.Groups[1].Value,CultureInfo.InvariantCulture)/(match.Groups[2].Success?100:1);
        var c=double.Parse(match.Groups[3].Value,CultureInfo.InvariantCulture);
        var h=double.Parse(match.Groups[4].Value,CultureInfo.InvariantCulture)*Math.PI/180;
        if(!double.IsFinite(l+c+h) || l<0 || l>1 || c<0) throw new FormatException("Invalid oklch components");
        (double R,double G,double B) Linear(double chroma)
        {
            var a=chroma*Math.Cos(h); var b=chroma*Math.Sin(h);
            var x=Math.Pow(l+0.3963377773761749*a+0.2158037573099136*b,3);
            var y=Math.Pow(l-0.1055613458156586*a-0.0638541728258133*b,3);
            var z=Math.Pow(l-0.0894841775298119*a-1.2914855480194092*b,3);
            return (4.0767416621*x-3.3077115913*y+0.2309699292*z,
                -1.2684380046*x+2.6097574011*y-0.3413193965*z,
                -0.0041960863*x-0.7034186147*y+1.7076147010*z);
        }
        static bool InGamut((double R,double G,double B) rgb)
            => rgb.R>=-0.000001 && rgb.R<=1.000001 && rgb.G>=-0.000001 && rgb.G<=1.000001 && rgb.B>=-0.000001 && rgb.B<=1.000001;
        var linear=Linear(c);
        if(!InGamut(linear))
        {
            var lower=0d; var upper=c;
            for(var i=0;i<24;i++) { var middle=(lower+upper)/2; if(InGamut(Linear(middle))) lower=middle; else upper=middle; }
            linear=Linear(lower);
        }
        static int Encode(double channel)
        {
            channel=Math.Clamp(channel,0,1);
            var srgb=channel<=0.0031308?12.92*channel:1.055*Math.Pow(channel,1/2.4)-0.055;
            return (int)Math.Round(srgb*255);
        }
        return Color.FromArgb(Encode(linear.R),Encode(linear.G),Encode(linear.B));
    }
}
