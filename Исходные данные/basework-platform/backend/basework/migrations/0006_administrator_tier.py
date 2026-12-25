from django.db import migrations, models


class Migration(migrations.Migration):
    dependencies = [('basework', '0005_user_administration')]

    operations = [
        migrations.AddField(
            model_name='administrator',
            name='is_primary',
            field=models.BooleanField(default=True, db_default=True),
        ),
    ]
